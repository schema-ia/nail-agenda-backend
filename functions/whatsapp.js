const {getFirestore, Timestamp} = require('firebase-admin/firestore');
const {defineSecret} = require('firebase-functions/params');
const {onTaskDispatched} = require('firebase-functions/v2/tasks');
const {onRequest} = require('firebase-functions/v2/https');
const {REGION, OUTBOX, eligibility, normalizePhone, isCurrent, validSignature, templatePayload} = require('./whatsapp-policy');
const {pilotRef} = require('./whatsapp-outbox');

const token = defineSecret('WHATSAPP_ACCESS_TOKEN');
const appSecret = defineSecret('WHATSAPP_APP_SECRET');
const verifyToken = defineSecret('WHATSAPP_VERIFY_TOKEN');
const db = () => getFirestore();
const jobRef = (id) => db().collection(OUTBOX).doc(id);
const statusField = (job) => job.kind === 'initial' ? 'whatsappInitialStatus' : 'whatsappReminderStatus';
const idPattern = /^[a-f0-9]{64}$/;

async function loadContext(tx, job) {
  const appointmentRef = db().collection('appointment').doc(job.appointmentId);
  const [appointment, salon, customers, config] = await Promise.all([
    tx.get(appointmentRef),
    tx.get(db().collection('empresa').doc(job.empresaId)),
    tx.get(db().collection('customer').where('empresaId', '==', job.empresaId)
      .where('rowKey', '==', job.customerId).limit(2)),
    tx.get(pilotRef(db())),
  ]);
  return {
    appointmentRef, appointment: appointment.data(), salon: salon.data(),
    customer: customers.size === 1 ? customers.docs[0].data() : {},
    config: config.data(),
  };
}

function eligibleContext(ctx, job) {
  if (ctx.salon?.proprietariaUid !== job.empresaId || ctx.appointment?.customerId !== job.customerId) return 'outsidePilot';
  return eligibility(ctx.config, job.empresaId, ctx.customer, job.phone, job.customerId);
}

async function claim(ref) {
  return db().runTransaction(async (tx) => {
    const job = (await tx.get(ref)).data();
    if (!job || !['pending', 'queued', 'sending'].includes(job.state)) return null;
    if (job.state === 'sending' && Date.now() - job.claimedAt.toMillis() < 90000) {
      throw new Error('Envio ainda em processamento.');
    }
    const ctx = await loadContext(tx, job);
    const current = isCurrent(ctx.appointment, job);
    const allowed = eligibleContext(ctx, job);
    if (!current || allowed !== 'pending' || job.state === 'sending') {
      const state = job.state === 'sending' ? 'uncertain' : !current ? 'invalidated' : allowed;
      tx.update(ref, {state});
      if (current) tx.update(ctx.appointmentRef, {[statusField(job)]: state});
      return null;
    }
    if (ctx.config.singleSend !== false && (ctx.config.consumedBy || !ctx.config.customerId)) {
      tx.update(ref, {state: 'disabled'});
      tx.update(ctx.appointmentRef, {[statusField(job)]: 'disabled'});
      return null;
    }
    if (!/^\d+$/.test(ctx.config.phoneNumberId ?? '') || !/^v\d+\.0$/.test(ctx.config.graphVersion ?? '')) {
      tx.update(ref, {state: 'failed'});
      tx.update(ctx.appointmentRef, {[statusField(job)]: 'failed'});
      return null;
    }
    if (ctx.config.singleSend !== false) {
      tx.update(pilotRef(db()), {consumedBy: ref.id});
    }
    tx.update(ref, {state: 'sending', claimedAt: Timestamp.now(), sender: ctx.config.phoneNumberId});
    return {...ctx, job};
  });
}

async function complete(ref, state, messageId) {
  await db().runTransaction(async (tx) => {
    const job = (await tx.get(ref)).data();
    if (job?.state !== 'sending') return;
    const booking = db().collection('appointment').doc(job.appointmentId);
    const appointment = (await tx.get(booking)).data();
    tx.update(ref, {state, ...(messageId ? {messageId} : {})});
    if (isCurrent(appointment, job)) tx.update(booking, {[statusField(job)]: state});
  });
}

exports.sendWhatsAppNotifications = onTaskDispatched({
  region: REGION, secrets: [token], timeoutSeconds: 60,
  retryConfig: {maxAttempts: 5, minBackoffSeconds: 60},
  rateLimits: {maxConcurrentDispatches: 3},
}, async (request) => {
  const id = request.data?.id;
  if (!idPattern.test(id ?? '')) return;
  const ref = jobRef(id);
  const ctx = await claim(ref);
  if (!ctx) return;
  let payload;
  try {
    payload = templatePayload(id, ctx.job, ctx.appointment, ctx.customer, ctx.salon);
  } catch {
    await complete(ref, 'failed');
    return;
  }
  let state = 'uncertain';
  let messageId;
  try {
    const response = await fetch(
      `https://graph.facebook.com/${ctx.config.graphVersion}/${ctx.config.phoneNumberId}/messages`, {
        method: 'POST', headers: {Authorization: 'Bearer ' + token.value(), 'Content-Type': 'application/json'},
        body: JSON.stringify(payload), signal: AbortSignal.timeout(15000),
      });
    if (response.ok) {
      messageId = (await response.json()).messages?.[0]?.id;
      if (typeof messageId === 'string' && messageId) state = 'sent';
    } else if (response.status < 500) {
      state = 'failed';
    }
  } catch {
    // A timeout can happen after Meta accepted the message. Never resend blindly.
  }
  await complete(ref, state, state === 'sent' ? messageId : undefined);
});

async function handleStatus(status, sender) {
  const id = status.biz_opaque_callback_data;
  if (!idPattern.test(id ?? '') || typeof status.id !== 'string' || !status.id
      || !['sent', 'delivered', 'read', 'failed'].includes(status.status)) return;
  const ref = jobRef(id);
  await db().runTransaction(async (tx) => {
    const job = (await tx.get(ref)).data();
    if (!job || job.sender !== sender || normalizePhone(status.recipient_id) !== job.phone
        || (job.messageId && job.messageId !== status.id)
        || !['sending', 'uncertain', 'sent', 'failed', 'delivered'].includes(job.state)) return;
    const state = status.status === 'read' || status.status === 'delivered' ? 'delivered' : status.status;
    if (job.state === 'delivered' || (job.state === 'failed' && state === 'sent')) return;
    const booking = db().collection('appointment').doc(job.appointmentId);
    const appointment = (await tx.get(booking)).data();
    tx.update(ref, {state, messageId: status.id});
    if (isCurrent(appointment, job)) tx.update(booking, {[statusField(job)]: state});
  });
}

async function handleReply(message, sender) {
  const payload = message.type === 'button' ? message.button?.payload : message.interactive?.button_reply?.id;
  const match = typeof payload === 'string' && /^([a-f0-9]{64}):(confirm|reschedule)$/.exec(payload);
  if (!match || !message.id || !message.context?.id) return;
  await db().runTransaction(async (tx) => {
    const job = (await tx.get(jobRef(match[1]))).data();
    if (!job || job.sender !== sender || job.messageId !== message.context.id
        || normalizePhone(message.from) !== job.phone) return;
    const ctx = await loadContext(tx, job);
    if (!isCurrent(ctx.appointment, job) || eligibleContext(ctx, job) !== 'pending'
        || ctx.config.phoneNumberId !== sender || ctx.appointment.whatsappConfirmation !== 'awaiting') return;
    tx.update(ctx.appointmentRef, {whatsappConfirmation: match[2] === 'confirm' ? 'confirmed' : 'reschedule'});
    if (match[2] === 'confirm' && ctx.config.singleSend !== false && ctx.config.consumedBy === match[1]) {
      tx.update(pilotRef(db()), {active: false});
    }
  });
}

exports.whatsappWebhook = onRequest({region: REGION, invoker: 'public', secrets: [appSecret, verifyToken]},
  async (req, res) => {
    if (req.method === 'GET') {
      if (req.query['hub.mode'] === 'subscribe' && req.query['hub.verify_token'] === verifyToken.value()
          && typeof req.query['hub.challenge'] === 'string') {
        return res.status(200).type('text/plain').send(req.query['hub.challenge']);
      }
      return res.sendStatus(403);
    }
    if (req.method !== 'POST') return res.sendStatus(405);
    if (!validSignature(req.rawBody, req.get('X-Hub-Signature-256'), appSecret.value())) return res.sendStatus(403);
    try {
      if (req.body?.object === 'whatsapp_business_account') {
        for (const entry of req.body.entry ?? []) {
          for (const change of entry.changes ?? []) {
            const sender = change.value?.metadata?.phone_number_id;
            if (change.field !== 'messages' || !sender) continue;
            for (const status of change.value.statuses ?? []) await handleStatus(status, sender);
            for (const message of change.value.messages ?? []) await handleReply(message, sender);
          }
        }
      }
      return res.sendStatus(200);
    } catch {
      return res.sendStatus(503);
    }
  });
