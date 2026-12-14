const {test, after} = require('node:test');
const assert = require('node:assert/strict');
const admin = require('firebase-admin');
const {getFirestore, Timestamp} = require('firebase-admin/firestore');

if (!/^127\.0\.0\.1:\d+$/.test(process.env.FIRESTORE_EMULATOR_HOST ?? '')) {
  throw new Error('Run this suite against a local Firestore emulator.');
}
process.env.GCLOUD_PROJECT = 'demo-smart-returns';
const functions = require('../index');
const {keyFor, reconcile, salonDay} = require('../smartReturns');
const db = getFirestore();
const DAY = 86400000;
const now = Date.now();
const date = (days) => Timestamp.fromMillis(now + days * DAY);
const doc = (collection, id) => db.collection(collection).doc(id);
const appointment = (rowKey, customerId, servicoId, days, status = 'Concluído', more = {}) => ({
  rowKey, customerId, servicoId, empresaId: 'salon-a', ownerId: 'salon-a',
  profissionalId: 'ana', profissionalNome: 'Ana', customer: 'Camila Barbosa',
  start: date(days), end: Timestamp.fromMillis(now + days * DAY + 1800000),
  status, durationMinutes: 30, total: 50, ...more,
});
const pair = (customerId, servicoId) => ({empresaId: 'salon-a', customerId, servicoId});
const ref = (customer, service) => doc('smartReturn', keyFor(pair(customer, service)));
const saved = async (customer, service) => (await ref(customer, service).get()).data();
const call = (name, data, uid = 'salon-a') => functions[name].run({data, auth: {uid}});
const status = (appointmentId, next) => call('updateAppointmentOutcome', {appointmentId, status: next});
async function service(id, days) {
  const reference = doc('service', id);
  const before = await reference.get();
  await reference.set({empresaId: 'salon-a', ownerId: 'salon-a', rowKey: id, name: id,
    active: true, durationMinutes: 30, price: 50,
    ...(days === undefined ? {} : {returnIntervalDays: days})});
  const after = await reference.get();
  await functions.syncReturnService.run({data: {before, after}, params: {id}});
}
async function reserve(rowKey, customerId, serviceId, professionalId, start, more = {}) {
  return functions.reserveAppointment.run({responseVersion: 2, booking: {
    rowKey, customerId, servicoId: serviceId, profissionalId: professionalId, start,
    end: start + 1800000, reschedule: false, title: 'Teste', durationMinutes: 30, total: 50, ...more,
  }}, {auth: {uid: 'salon-a'}});
}
after(async () => admin.app().delete());

test('Retorno Inteligente e reservas com dados fictícios', async (t) => {
  const batch = db.batch();
  for (const uid of ['salon-a', 'salon-b']) batch.set(doc('empresa', uid), {proprietariaUid: uid});
  for (const id of ['camila', 'bia', 'clara', 'diana']) {
    batch.set(doc('customer', id), {empresaId: 'salon-a', rowKey: id, name: id});
  }
  for (const id of ['ana', 'luz', 'closed']) {
    batch.set(doc('profissional', id), {empresaId: 'salon-a', rowKey: id, nome: id,
      ...(id === 'closed' ? {workWeekConfigured: true, workWeek: []} : {})});
  }
  for (const entry of [
    appointment('old', 'camila', 'lashes', -40, 'Concluído', {
      returnDate: date(-30), returnStatus: 'Pendente',
    }),
    appointment('late', 'camila', 'lashes', -20),
    appointment('today', 'bia', 'lashes', -15),
    appointment('soon', 'clara', 'lashes', -13),
    appointment('different', 'camila', 'nails', -16),
    appointment('foreign', 'diana', 'lashes', -50, 'Concluído', {
      empresaId: 'salon-b', ownerId: 'salon-b',
    }),
    appointment('future-done', 'camila', 'lashes', 3),
    appointment('no-show', 'camila', 'lashes', -1, 'Falta'),
    appointment('cancelled', 'camila', 'lashes', -1, 'Cancelado'),
  ]) batch.set(doc('appointment', entry.rowKey), entry);
  await batch.commit();

  await t.test('sem intervalo, ativação histórica, situações e serviços independentes', async () => {
    await reconcile(pair('camila', 'lashes'));
    assert.equal(await saved('camila', 'lashes'), undefined);
    for (const disabled of [undefined, null, '', 0, -5, 1.5]) {
      await service('lashes', disabled);
      await reconcile(pair('camila', 'lashes'));
      assert.equal(await saved('camila', 'lashes'), undefined);
    }
    await service('lashes', 15);
    const today = salonDay(now);
    assert.equal((await saved('camila', 'lashes')).dueDay, today - 5);
    assert.equal((await saved('bia', 'lashes')).dueDay, today);
    assert.equal((await saved('clara', 'lashes')).dueDay, today + 2);
    assert.equal((await saved('camila', 'lashes')).professionalName, 'Ana');
    assert.equal(await saved('diana', 'lashes'), undefined);
    await service('nails', 15);
    assert.equal((await saved('camila', 'nails')).dueDay, today - 1);
    assert.equal((await doc('appointment', 'old').get()).get('returnStatus'), 'Pendente');
  });

  await t.test('agendamento com outra profissional, cancelamento, falta e reagendamento', async () => {
    const start = now + 5 * DAY;
    assert.equal((await reserve('future', 'camila', 'lashes', 'luz', start)).code, 'saved');
    assert.equal((await saved('camila', 'lashes')).state, 'booked');
    assert.equal((await saved('camila', 'nails')).state, 'pending');
    await status('future', 'Cancelado');
    assert.equal((await saved('camila', 'lashes')).state, 'pending');
    assert.equal((await reserve('future-2', 'camila', 'lashes', 'luz', start)).code, 'saved');
    assert.equal((await reserve('future-2', 'camila', 'nails', 'luz', start, {reschedule: true})).code, 'saved');
    assert.equal((await saved('camila', 'lashes')).state, 'pending');
    assert.equal((await saved('camila', 'nails')).state, 'booked');
    await status('future-2', 'Falta');
    assert.equal((await saved('camila', 'nails')).state, 'pending');
  });

  await t.test('contato, expiração, adiamento personalizado e função idempotente', async () => {
    const row = ref('camila', 'lashes');
    const before = await saved('camila', 'lashes');
    await call('updateSmartReturn', {id: row.id, cycle: before.lastAppointmentId, action: 'contact'});
    const contact = await saved('camila', 'lashes');
    assert.equal(contact.state, 'contacted');
    assert.equal(contact.nextProcessAt - contact.contactedAt, 7 * DAY);
    await functions.processarRetornosDiarios.run({});
    assert.equal((await saved('camila', 'lashes')).state, 'contacted');
    await row.update({contactedAt: now - 8 * DAY, nextProcessAt: now - DAY});
    await functions.processarRetornosDiarios.run({});
    const expired = await row.get();
    assert.equal(expired.get('state'), 'pending');
    assert.equal(expired.get('nextProcessAt'), null);
    await functions.processarRetornosDiarios.run({});
    assert.ok((await row.get()).updateTime.isEqual(expired.updateTime));
    await call('updateSmartReturn', {id: row.id, cycle: before.lastAppointmentId,
      action: 'snooze', snoozeDay: salonDay(now) + 11});
    const snoozed = await saved('camila', 'lashes');
    assert.equal(snoozed.state, 'snoozed');
    assert.equal(snoozed.dueDay, before.dueDay);
    assert.equal(snoozed.snoozeDay, salonDay(now) + 11);
  });

  await t.test('alterar, desativar, reativar e concluir com pagamento', async () => {
    await service('lashes', 21);
    assert.equal((await saved('camila', 'lashes')).dueDay, salonDay(now) + 1);
    await service('lashes', undefined);
    assert.equal((await saved('camila', 'lashes')).listed, false);
    await service('lashes', 15);
    assert.equal((await saved('camila', 'lashes')).state, 'snoozed');
    await doc('appointment', 'new-done').set(appointment('new-done', 'camila', 'lashes', -1, 'Marcado'));
    await call('updateAppointmentOutcome', {appointmentId: 'new-done', status: 'Concluído',
      paymentDate: now, complete: true, expectedTotal: 50});
    const result = await saved('camila', 'lashes');
    assert.equal(result.state, 'pending');
    assert.equal(result.snoozeDay, null);
    assert.equal(result.contactedAt, null);
    assert.equal(result.dueDay, salonDay(now) + 14);
    assert.equal((await doc('appointment', 'new-done').get()).get('paymentDate').toMillis(), now);
  });

  await t.test('isolamento da função e regras do Firestore', async () => {
    await assert.rejects(call('updateSmartReturn', {id: ref('camila', 'lashes').id,
      cycle: 'new-done', action: 'contact'}, 'salon-b'), {code: 'not-found'});
    await assert.rejects(call('updateAppointmentOutcome', {appointmentId: 'new-done',
      status: 'Falta'}, 'salon-b'), {code: 'not-found'});
    const jwt = (uid) => [
      {alg: 'none', typ: 'JWT'},
      {sub: uid, user_id: uid, aud: 'demo-smart-returns',
        iss: 'https://securetoken.google.com/demo-smart-returns', iat: Math.floor(now / 1000) - 15,
        exp: Math.floor(now / 1000) + 3600, firebase: {sign_in_provider: 'custom'}},
    ].map((data) => Buffer.from(JSON.stringify(data)).toString('base64url')).join('.') + '.';
    const url = `http://${process.env.FIRESTORE_EMULATOR_HOST}/v1/projects/demo-smart-returns/databases/(default)/documents/smartReturn/${ref('camila', 'lashes').id}`;
    const request = (uid, method = 'GET') => fetch(url, {method, headers: {Authorization: `Bearer ${jwt(uid)}`}});
    assert.equal((await request('salon-a')).status, 200);
    assert.equal((await request('salon-b')).status, 403);
    assert.equal((await request('salon-a', 'DELETE')).status, 403);
  });

  await t.test('rotina diária pagina somente projeções elegíveis', async () => {
    const collection = db.collection('smartReturn');
    const batch = db.batch();
    for (let i = 0; i < 105; i++) {
      batch.set(collection.doc(`eligible-${i}`), {
        empresaId: 'salon-b', state: 'booked', listed: false, dueDay: salonDay(now) - 1,
        nextProcessAt: now - 30000, contactedAt: null, snoozeDay: null,
      });
    }
    batch.set(collection.doc('not-yet-eligible'), {
      empresaId: 'salon-b', state: 'booked', listed: false, dueDay: salonDay(now) - 1,
      nextProcessAt: now + DAY,
    });
    await batch.commit();
    await functions.processarRetornosDiarios.run({});
    assert.equal((await collection.where('empresaId', '==', 'salon-b')
      .where('state', '==', 'pending').get()).size, 105);
    assert.equal((await collection.doc('not-yet-eligible').get()).get('state'), 'booked');
  });

  await t.test('horários de trabalho, concorrência e repetição da reserva', async () => {
    const start = now + 35 * DAY;
    assert.equal((await reserve('closed-time', 'camila', 'lashes', 'closed', start)).code, 'unavailable');
    const attempts = await Promise.all([
      reserve('race-a', 'camila', 'lashes', 'ana', start),
      reserve('race-b', 'bia', 'lashes', 'ana', start),
    ]);
    assert.deepEqual(attempts.map((x) => x.code).sort(), ['saved', 'unavailable']);
    const [id, customer] = attempts[0].code === 'saved' ? ['race-a', 'camila'] : ['race-b', 'bia'];
    assert.equal((await reserve(id, customer, 'lashes', 'ana', start)).code, 'saved');
    assert.equal((await doc('appointment', id).get()).get('returnDate'), undefined);
  });
});
