const assert = require('node:assert/strict');
const {createServer} = require('node:http');
const {test} = require('node:test');

test('saved booking queues only its initial confirmation', {
  skip: !process.env.FIRESTORE_EMULATOR_HOST,
}, async (t) => {
  const project = 'demo-nail-whatsapp';
  const {applicationDefault, initializeApp} = require('firebase-admin/app');
  const {getFirestore, Timestamp} = require('firebase-admin/firestore');
  const credential = applicationDefault();
  t.mock.method(credential, 'getAccessToken', async () => ({
    access_token: 'emulator-only', expires_in: 3600,
  }));
  initializeApp({projectId: project, credential});
  const db = getFirestore();
  t.after(() => db.terminate());
  const {reserveAppointment} = require('./reserveAppointment');
  const {recover} = require('./whatsapp-outbox');
  const {DAY} = require('./whatsapp-policy');
  const empresaId = 'queue-' + Date.now();
  const phone = '5511987654321';
  const requestLog = [];
  let unavailable = false;
  let queueFailure;
  const server = createServer(async (req, res) => {
    try {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      assert.equal(req.method, 'POST');
      assert.equal(req.url, '/projects/demo-nail-whatsapp/locations/southamerica-east1/queues/sendWhatsAppNotifications/tasks');
      const {task} = JSON.parse(Buffer.concat(chunks));
      const {data: {id}} = JSON.parse(Buffer.from(task.httpRequest.body, 'base64'));
      const outbox = await db.collection('whatsappOutbox').doc(id).get();
      assert.equal(outbox.get('kind'), 'initial');
      const saved = await db.collection('appointment').doc(outbox.get('appointmentId')).get();
      assert.equal(saved.get('empresaId'), empresaId);
      assert.equal(saved.get('status'), 'Marcado');
      assert.equal(task.name, req.url.slice(1) + '/' + id);
      requestLog.push(id);
      res.writeHead(unavailable ? 503 : 200, {'Content-Type': 'application/json'}).end('{}');
    } catch (error) {
      queueFailure = error;
      res.writeHead(400, {'Content-Type': 'application/json'}).end('{}');
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  process.env.CLOUD_TASKS_EMULATOR_HOST = '127.0.0.1:' + server.address().port;
  t.after(() => new Promise((resolve) => server.close(resolve)));

  await Promise.all([
    db.doc('whatsappConfig/pilot').set({active: true, empresaId, recipient: phone, remindersEnabled: false}),
    db.doc('empresa/' + empresaId).set({proprietariaUid: empresaId, nome: 'Salão Fictício'}),
    db.doc('profissional/' + empresaId).set({empresaId, rowKey: 'pro', nome: 'Bia'}),
    db.doc('service/' + empresaId).set({empresaId, rowKey: 'serv', name: 'Manicure'}),
  ]);

  const start = Date.now() + 2 * DAY;
  const make = (suffix, offset, changes) => ({
    rowKey: empresaId + '-' + suffix, profissionalId: 'pro', servicoId: 'serv',
    title: 'Manicure', total: 45, durationMinutes: 30, start: start + offset,
    end: start + offset + 1800000, returnDate: start + offset + DAY, reschedule: false,
    ...changes,
  });
  const book = (booking) => reserveAppointment.run({booking, responseVersion: 2}, {auth: {uid: empresaId}});
  const getJobs = async (booking) => (await db.collection('whatsappOutbox')
    .where('appointmentId', '==', booking.rowKey).get()).docs;

  const newCustomer = make('new', 0, {customerId: '', newCustomer: {
    name: 'Ana Fictícia', whatsapp: phone, whatsappConsent: true,
  }});
  assert.equal((await book(newCustomer)).code, 'saved');
  assert.ifError(queueFailure);
  const [first] = await getJobs(newCustomer);
  assert.deepEqual(requestLog, [first?.id]);
  assert.equal(first.get('state'), 'queued');
  assert.equal((await getJobs(newCustomer)).length, 1);
  assert.equal((await book(newCustomer)).code, 'saved');
  assert.deepEqual(requestLog, [first.id]);

  const customerRef = db.doc('customer/' + first.get('customerId'));
  assert.equal((await customerRef.get()).get('whatsappConsentSource'), 'appointmentForm');
  const existing = make('existing', DAY, {customerId: customerRef.id});
  unavailable = true;
  assert.equal((await book(existing)).code, 'saved');
  assert.ifError(queueFailure);
  const [second] = await getJobs(existing);
  assert.equal(second?.get('state'), 'pending');
  unavailable = false;
  await recover();
  assert.ifError(queueFailure);
  assert.equal((await second.ref.get()).get('state'), 'queued');
  assert.equal(requestLog.at(-1), second.id);

  const dateKey = (value) => new Intl.DateTimeFormat('sv-SE', {
    timeZone: 'America/Sao_Paulo', dateStyle: 'short',
  }).format(value);
  const professional = db.doc('profissional/' + empresaId);
  await professional.update({workExceptions: [dateKey(start + 2 * DAY) + '|']});
  const closed = make('closed', 2 * DAY, {customerId: customerRef.id});
  assert.equal((await book(closed)).code, 'unavailable');
  assert.equal((await db.doc('appointment/' + closed.rowKey).get()).exists, false);
  await professional.update({workExceptions: [dateKey(start + 2 * DAY) + '|0:1440']});
  await db.doc('whatsappConfig/pilot').update({active: false});
  assert.equal((await book(closed)).code, 'saved');
  assert.equal((await getJobs(closed)).length, 0);
  await db.doc('whatsappConfig/pilot').update({active: true});

  await customerRef.update({whatsappConsent: false, whatsappConsentAt: Timestamp.now()});
  const noConsent = make('no-consent', 3 * DAY, {customerId: customerRef.id});
  assert.equal((await book(noConsent)).code, 'saved');
  assert.equal((await getJobs(noConsent)).length, 0);
  assert.equal((await db.doc('appointment/' + noConsent.rowKey).get()).get('whatsappInitialStatus'), 'noConsent');
});
