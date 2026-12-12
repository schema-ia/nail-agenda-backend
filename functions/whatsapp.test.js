const assert = require('node:assert/strict');
const {test} = require('node:test');
const {createHmac} = require('node:crypto');
const {DAY, WINDOW, reminderTime, validSignature, normalizePhone} = require('./whatsapp-policy');

test('reminder cutoff, distant dates, and accelerated pilot', () => {
  assert.equal(reminderTime(DAY, 0), null);
  assert.equal(reminderTime(DAY + 1, 0), 1);
  assert.ok(reminderTime(40 * DAY, 0) > WINDOW);
  assert.equal(reminderTime(600000, 0, 5), 300000);
  assert.equal(reminderTime(600000, 0, 61), null);
});

test('normalizes a Brazilian number and authenticates exact webhook bytes', () => {
  assert.equal(normalizePhone('+55 (11) 98765-4321'), '5511987654321');
  assert.equal(normalizePhone('5511987654321x'), '');
  const raw = Buffer.from('{"test":true}');
  const signature = 'sha256=' + createHmac('sha256', 'fictitious').update(raw).digest('hex');
  assert.ok(validSignature(raw, signature, 'fictitious'));
  assert.equal(validSignature(Buffer.from('{}'), signature, 'fictitious'), false);
});

test('reservation, queue, Graph and webhook with fictional tenants', {
  skip: !process.env.FIRESTORE_EMULATOR_HOST,
}, async (t) => {
  process.env.GCLOUD_PROJECT = 'demo-nail-whatsapp';
  process.env.WHATSAPP_ACCESS_TOKEN = 'fictitious';
  process.env.WHATSAPP_APP_SECRET = 'fictitious';
  const {getFirestore, Timestamp} = require('firebase-admin/firestore');
  const {getFunctions} = require('firebase-admin/functions');
  const {reserveAppointment, sendWhatsAppNotifications, whatsappWebhook} = require('./index');
  const {recover} = require('./whatsapp-outbox');
  const db = getFirestore();
  const prefix = 'pilot-' + Date.now();
  const phone = '5511987654321';
  const tasks = new Map();
  let enqueueError = false;
  t.mock.method(getFunctions(), 'taskQueue', () => ({
    enqueue: async (body, options) => {
      assert.equal(body.id, options.id);
      if (enqueueError) throw new Error('Cloud Tasks unavailable');
      tasks.set(body.id, options.scheduleTime);
    },
  }));
  let graphStatus = 200;
  const sends = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.match(url, /^https:\/\/graph\.facebook\.com\//);
    sends.push(JSON.parse(options.body));
    return new Response(JSON.stringify({messages: [{id: 'wamid.' + sends.length}]}), {status: graphStatus});
  });
  const appointment = (id) => db.doc('appointment/' + id);
  const settings = db.doc('whatsappConfig/pilot');
  const config = {active: true, empresaId: prefix, recipient: phone, phoneNumberId: '101',
    graphVersion: 'v27.0', singleSend: false, remindersEnabled: true, reminderMinutes: 5};
  await Promise.all([
    settings.set(config),
    db.doc('empresa/' + prefix).set({proprietariaUid: prefix, nome: 'Salão Exemplo'}),
    db.doc('profissional/' + prefix).set({empresaId: prefix, rowKey: 'pro', nome: 'Bia'}),
    db.doc('service/' + prefix).set({empresaId: prefix, rowKey: 'serv', name: 'Manicure'}),
  ]);
  const start = Date.now() + 2 * DAY;
  const make = (suffix, changes = {}) => ({
    rowKey: prefix + suffix, customerId: 'existing', profissionalId: 'pro', servicoId: 'serv',
    title: 'Manicure', total: 45, durationMinutes: 30, start, end: start + 1800000,
    returnDate: start + DAY, reschedule: false, ...changes,
  });
  const book = (booking) => reserveAppointment.run({booking, responseVersion: 2}, {auth: {uid: prefix}});
  const jobs = async (booking) => (await db.collection('whatsappOutbox')
    .where('appointmentId', '==', booking.rowKey).get()).docs;
  const send = (doc) => sendWhatsAppNotifications.run({data: {id: doc.id}});
  const webhook = async (message, sign = true) => {
    const body = {object: 'whatsapp_business_account', entry: [{changes: [{
      field: 'messages', value: {metadata: {phone_number_id: '101'}, messages: [message]},
    }]}]};
    const rawBody = Buffer.from(JSON.stringify(body));
    const signature = 'sha256=' + createHmac('sha256', 'fictitious').update(rawBody).digest('hex');
    let code;
    await whatsappWebhook({
      method: 'POST', body, rawBody, get: () => sign ? signature : '',
    }, {sendStatus: (status) => { code = status; }});
    return code;
  };
  const onboarding = make('-new', {customerId: '', newCustomer: {
    name: 'Ana Fictícia', whatsapp: phone, whatsappConsent: true,
  }});
  enqueueError = true;
  assert.equal((await book(onboarding)).code, 'saved');
  const newJobs = await jobs(onboarding);
  assert.equal(newJobs.length, 2);
  assert.ok(newJobs.every((doc) => doc.get('state') === 'pending'));
  const newRecord = (await appointment(onboarding.rowKey).get()).data();
  const customerRef = db.doc('customer/' + newRecord.customerId);
  assert.equal((await customerRef.get()).get('whatsappConsentSource'), 'appointmentForm');
  enqueueError = false;
  await recover();
  assert.equal(tasks.size, 2);
  assert.equal((await book(onboarding)).code, 'saved');
  const initial = newJobs.find((doc) => doc.get('kind') === 'initial');
  await send(initial);
  await send(initial);
  assert.equal(sends.length, 1);
  assert.deepEqual(sends[0].template.components[0].parameters.slice(0, 4).map((value) => value.text),
    ['Ana', 'Salão Exemplo', 'Manicure', 'Bia']);
  const reply = {type: 'button', id: 'incoming', from: phone, context: {id: 'wamid.1'},
    button: {payload: initial.id + ':confirm'}};
  assert.equal(await webhook(reply, false), 403);
  assert.equal(await webhook({...reply, from: '5511977777777'}), 200);
  assert.equal((await appointment(onboarding.rowKey).get()).get('whatsappConfirmation'), 'awaiting');
  assert.equal(await webhook(reply), 200);
  assert.equal(await webhook(reply), 200);
  assert.equal((await appointment(onboarding.rowKey).get()).get('whatsappConfirmation'), 'confirmed');
  const moved = make('-new', {reschedule: true, customerId: newRecord.customerId,
    start: start + DAY, end: start + DAY + 1800000});
  assert.equal((await book(moved)).code, 'saved');
  assert.equal(await webhook(reply), 200);
  assert.equal((await appointment(moved.rowKey).get()).get('whatsappConfirmation'), 'awaiting');
  await send(newJobs.find((doc) => doc.get('kind') === 'reminder'));
  assert.equal(sends.length, 1);
  const movedJobs = (await jobs(moved)).filter((doc) => doc.get('version') === 2);
  graphStatus = 400;
  await send(movedJobs.find((doc) => doc.get('kind') === 'initial'));
  assert.equal((await appointment(moved.rowKey).get()).get('whatsappInitialStatus'), 'failed');
  await appointment(moved.rowKey).update({status: 'Cancelado'});
  await send(movedJobs.find((doc) => doc.get('kind') === 'reminder'));
  assert.equal(sends.length, 2);
  await customerRef.update({whatsappConsent: false, whatsappConsentAt: Timestamp.now()});
  const denied = make('-denied', {customerId: newRecord.customerId});
  assert.equal((await book(denied)).code, 'saved');
  assert.equal((await appointment(denied.rowKey).get()).get('whatsappInitialStatus'), 'noConsent');
  assert.equal((await jobs(denied)).length, 0);
  const missing = make('-missing', {start: start + 2 * DAY, end: start + 2 * DAY + 1800000,
    customerId: '', newCustomer: {name: 'Maria Fictícia', whatsapp: ''}});
  assert.equal((await book(missing)).code, 'saved');
  assert.equal((await appointment(missing.rowKey).get()).get('whatsappInitialStatus'), 'invalidPhone');
  await db.terminate();
});
