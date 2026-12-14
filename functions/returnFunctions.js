const admin = require('firebase-admin');
const {getFirestore, Timestamp} = require('firebase-admin/firestore');
const {onCall, HttpsError} = require('firebase-functions/v2/https');
const {onDocumentWritten} = require('firebase-functions/v2/firestore');
const {onSchedule} = require('firebase-functions/v2/scheduler');
const {
  controls, idValid, keyFor, pairOf, planAppointmentChange, reconcile, planReturn,
  sameSalon, forPages, salonDay,
} = require('./smartReturns');
const {interval} = require('./returnState');

if (!admin.apps.length) admin.initializeApp();
const region = 'southamerica-east1';
const options = {region, minInstances: 0, maxInstances: 20};
const invalid = (message) => new HttpsError('invalid-argument', message);

async function owner(db, tx, request) {
  const uid = request.auth?.uid;
  if (!uid) throw new HttpsError('unauthenticated', 'Entre novamente para continuar.');
  const salon = await tx.get(db.collection('empresa').doc(uid));
  if (salon.get('proprietariaUid') !== uid) {
    throw new HttpsError('permission-denied', 'Salão indisponível para esta conta.');
  }
  return uid;
}

exports.updateAppointmentOutcome = onCall(options, async (request) => {
  const {appointmentId, status, paymentDate, expectedTotal, complete} = request.data ?? {};
  if (!idValid(appointmentId) || !['Concluído', 'Cancelado', 'Falta'].includes(status)) {
    throw invalid('Confira o atendimento e a situação.');
  }
  const isPayment = paymentDate != null;
  if (isPayment && (status !== 'Concluído' || typeof complete !== 'boolean' ||
      !Number.isSafeInteger(paymentDate) || Math.abs(paymentDate) > 253402300799999 ||
      !Number.isFinite(expectedTotal) || expectedTotal < 0)) {
    throw invalid('Confira os dados do pagamento.');
  }
  const db = getFirestore();
  await db.runTransaction(async (tx) => {
    const empresaId = await owner(db, tx, request);
    const matches = await tx.get(sameSalon(db, 'appointment', empresaId, appointmentId));
    if (matches.size !== 1) throw new HttpsError('not-found', 'Atendimento indisponível neste salão.');
    const row = matches.docs[0];
    const before = row.data();
    const payment = isPayment ? Timestamp.fromMillis(paymentDate) : null;
    if (before.status === status && (!isPayment || before.paymentDate?.isEqual(payment))) return;
    if (before.paymentDate != null || before.status !== (isPayment && !complete ? 'Concluído' : 'Marcado')) {
      throw new HttpsError('failed-precondition', 'A situação mudou. Abra o atendimento novamente.');
    }
    if (isPayment && before.total !== expectedTotal) {
      throw new HttpsError('failed-precondition', 'O valor do atendimento mudou. Abra o atendimento novamente.');
    }
    const fields = {status, smartReturnOutcome: status, ...(isPayment ? {paymentDate: payment} : {})};
    const save = before.status === status ? () => {} :
      await planAppointmentChange(db, tx, row.id, before, {...before, ...fields});
    save();
    tx.update(row.ref, fields);
  });
  return {ok: true};
});

exports.updateSmartReturn = onCall(options, async (request) => {
  const {id, cycle, action, snoozeDay} = request.data ?? {};
  if (!/^[0-9a-f]{64}$/.test(id ?? '') || !idValid(cycle) || !['contact', 'snooze'].includes(action)) {
    throw invalid('Confira o retorno selecionado.');
  }
  const db = getFirestore();
  await db.runTransaction(async (tx) => {
    const uid = await owner(db, tx, request);
    const old = await tx.get(db.collection(controls).doc(id));
    const pair = pairOf(old.data());
    if (pair?.empresaId !== uid || keyFor(pair) !== id) {
      throw new HttpsError('not-found', 'Retorno indisponível neste salão.');
    }
    if (old.get('lastAppointmentId') !== cycle || !old.get('listed')) {
      throw new HttpsError('failed-precondition', 'O retorno mudou. Atualize a lista.');
    }
    const now = Date.now();
    if (action === 'snooze' && (!Number.isInteger(snoozeDay) ||
        snoozeDay <= salonDay(now) || snoozeDay > salonDay(now) + 36500)) {
      throw invalid('Escolha uma data futura para o retorno.');
    }
    const save = await planReturn(db, tx, pair, {
      previousSnapshot: old, now,
      override: (previous) => action === 'contact'
        ? {...previous, contactedAt: now, snoozeDay: null}
        : {...previous, snoozeDay},
    });
    save();
  });
  return {ok: true};
});

// Compatibility with installed builds that still update appointment status directly.
exports.syncReturnAppointment = onDocumentWritten({
  ...options, document: 'appointment/{id}', retry: true,
}, async ({data}) => {
  const before = data?.before.data();
  const after = data?.after.data();
  if (before && after && before.status === after.status && before.start?.isEqual(after.start) &&
      before.empresaId === after.empresaId && before.customerId === after.customerId &&
      before.servicoId === after.servicoId && before.profissionalId === after.profissionalId) return;
  if (after && before?.status !== after.status && after.smartReturnOutcome === after.status) return;
  if ((!before && after?.status === 'Marcado') ||
      (before?.status === 'Marcado' && after?.status === 'Marcado')) {
    // reserveAppointment already reconciles these writes in its transaction.
    if (after.smartReturnSync === true) return;
  }
  const pairs = new Map();
  for (const pair of [pairOf(before), pairOf(after)]) {
    if (pair) pairs.set(keyFor(pair), pair);
  }
  await Promise.all([...pairs.values()].map((pair) => reconcile(pair)));
});

exports.syncReturnService = onDocumentWritten({
  ...options, document: 'service/{id}', retry: true, timeoutSeconds: 540, maxInstances: 5,
}, async ({data, params}) => {
  const before = data?.before.data();
  const after = data?.after.data();
  const oldDays = interval(before);
  const newDays = interval(after);
  if (oldDays === newDays && (!newDays || before?.name === after?.name)) return;
  const empresaId = after?.empresaId ?? before?.empresaId;
  const servicoId = after?.rowKey ?? before?.rowKey ?? params.id;
  if (![empresaId, servicoId].every(idValid)) return;
  const db = getFirestore();
  // Include previous cycles on edits/off. Scan completed history only on opt-in.
  const collection = !oldDays && newDays ? 'appointment' : controls;
  let query = db.collection(collection).where('empresaId', '==', empresaId)
    .where('servicoId', '==', servicoId);
  if (collection === 'appointment') query = query.where('status', '==', 'Concluído');
  const seen = new Set();
  await forPages(query, async (row) => {
    const pair = pairOf(row.data());
    if (!pair || seen.has(pair.customerId)) return;
    seen.add(pair.customerId);
    await reconcile(pair);
  });
});

exports.processarRetornosDiarios = onSchedule({
  region, schedule: '0 5 * * *', timeZone: 'America/Sao_Paulo',
  minInstances: 0, maxInstances: 1, memory: '256MiB', timeoutSeconds: 540,
  retryCount: 3, minBackoffSeconds: 60, maxBackoffSeconds: 600,
}, async () => {
  const db = getFirestore();
  const now = Date.now();
  await forPages(db.collection(controls).where('nextProcessAt', '<=', now)
    .where('nextProcessAt', '>', 0).orderBy('nextProcessAt'), async (row) => {
    await db.runTransaction(async (tx) => {
      const current = await tx.get(row.ref);
      const value = current.data();
      if (!value?.nextProcessAt || value.nextProcessAt > now) return;
      if (value.state === 'booked') {
        const save = await planReturn(db, tx, pairOf(value), {previousSnapshot: current, now});
        save();
      } else {
        // Expiry changes visibility only. Reservation and outcome writers use the same document.
        const endContact = (value.contactedAt ?? 0) + 7 * 86400000;
        const contacted = endContact > now;
        tx.update(row.ref, {
          listed: true, state: contacted ? 'contacted' : 'pending',
          displayDay: contacted ? salonDay(value.contactedAt) : value.dueDay,
          nextProcessAt: contacted ? endContact : null,
        });
      }
    });
  });
});
