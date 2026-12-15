const {test, after} = require('node:test');
const assert = require('node:assert/strict');
const admin = require('firebase-admin');
const {getFirestore, Timestamp} = require('firebase-admin/firestore');

if (!/^127\.0\.0\.1:\d+$/.test(process.env.FIRESTORE_EMULATOR_HOST ?? '')) {
  throw new Error('Run this suite against a local Firestore emulator.');
}
const project = 'demo-smart-returns';
process.env.GCLOUD_PROJECT = project;
const functions = require('../index');
const db = getFirestore();
const root = `projects/${project}/databases/(default)/documents`;
const base = `http://${process.env.FIRESTORE_EMULATOR_HOST}/v1/${root}`;
const day = 86400000;
const now = Date.now();
// Future bookings always start at 12:00 in São Paulo, even when CI runs at 23:59.
const noon = (offset) => Math.floor((now - 3 * 3600000) / day) * day + offset * day + 15 * 3600000;
const time = (offset) => Timestamp.fromMillis(now + offset * day);
const doc = (path) => db.doc(path);
const company = 'salon-a';
const key = (customer, service = 'lashes') => `${company}~${customer}~${service}`;
const pathFor = (customer, service) => `smartReturn/${key(customer, service)}`;
const cycle = async (customer, service) => (await doc(pathFor(customer, service)).get()).data();

function auth(uid) {
  const body = {sub: uid, user_id: uid, aud: project, iss: `https://securetoken.google.com/${project}`,
    iat: Math.floor(now / 1000) - 15, exp: Math.floor(now / 1000) + 3600,
    firebase: {sign_in_provider: 'custom'}};
  return 'Bearer ' + [{alg: 'none', typ: 'JWT'}, body]
    .map((x) => Buffer.from(JSON.stringify(x)).toString('base64url')).join('.') + '.';
}

function firestoreValue(value) {
  if (value instanceof Timestamp) return {timestampValue: value.toDate().toISOString()};
  if (value === null) return {nullValue: null};
  if (typeof value === 'number') return Number.isInteger(value)
    ? {integerValue: String(value)} : {doubleValue: value};
  if (typeof value === 'boolean') return {booleanValue: value};
  return {stringValue: value};
}

function write(path, data, mask = Object.keys(data)) {
  const fields = Object.fromEntries(Object.entries(data).map(([name, value]) => [name, firestoreValue(value)]));
  const update = {name: `${root}/${path}`, fields};
  return mask === null ? {update} : {update, updateMask: {fieldPaths: mask}};
}

async function commit(writes, expected = 200, uid = company) {
  const response = await fetch(base + ':commit', {
    method: 'POST',
    headers: {Authorization: auth(uid), 'Content-Type': 'application/json'},
    body: JSON.stringify({writes}),
  });
  assert.equal(response.status, expected, await response.text());
}

function appointment(id, customer, service, offset, extras = {}) {
  return {rowKey: id, empresaId: company, ownerId: company, customerId: customer,
    servicoId: service, profissionalId: 'ana', profissionalNome: 'Ana', customer: 'Camila Barbosa',
    start: time(offset), end: Timestamp.fromMillis(time(offset).toMillis() + 1800000),
    status: 'Marcado', durationMinutes: 30, total: 50, ...extras};
}

function projection(booking, service, id = booking.rowKey) {
  const returnId = key(booking.customerId, booking.servicoId);
  const dueAt = Timestamp.fromMillis(booking.start.toMillis() + service.returnIntervalDays * day);
  return {returnId, empresaId: booking.empresaId, customerId: booking.customerId,
    customerName: booking.customer, servicoId: booking.servicoId, serviceName: service.name,
    lastAppointmentId: id, lastStart: booking.start, professionalId: booking.profissionalId,
    professionalName: booking.profissionalNome, serviceGeneration: service.returnGeneration ?? 0,
    dueAt, nextProcessAt: dueAt, contactedAt: null, snoozeUntil: null, pauseCycleId: null, state: 'scheduled'};
}

async function complete(row, options = {}) {
  const config = (await doc(`service/${row.servicoId}`).get()).data();
  const data = {status: 'Concluído', ...options};
  const writes = [write(`appointment/${row.rowKey}`, data)];
  const previous = await cycle(row.customerId, row.servicoId);
  if (Number.isInteger(config?.returnIntervalDays) && config.returnIntervalDays > 0 &&
      row.start.toMillis() <= now && (!previous || previous.lastStart.toMillis() < row.start.toMillis())) {
    writes.push(write(pathFor(row.customerId, row.servicoId), projection(row, config), null));
  }
  await commit(writes);
}

async function futureFor(customer, service = 'lashes') {
  const query = await db.collection('appointment').where('empresaId', '==', company)
    .where('customerId', '==', customer).where('servicoId', '==', service)
    .where('status', '==', 'Marcado').where('start', '>', Timestamp.fromMillis(now))
    .orderBy('start', 'desc').limit(1).get();
  return query.docs[0]?.id;
}

async function reserve(id, customerId, professionalId, start) {
  return functions.reserveAppointment.run({responseVersion: 2, booking: {
    rowKey: id, customerId, servicoId: 'lashes', profissionalId: professionalId, start,
    end: start + 1800000, reschedule: false, title: 'Teste', durationMinutes: 30, total: 50,
  }}, {auth: {uid: company}});
}

after(async () => admin.app().delete());

test('Retorno Inteligente e reservas com gravações do aplicativo', async (t) => {
  assert.deepEqual(Object.keys(functions).sort(), ['criarAssinatura', 'processarRetornosDiarios', 'reserveAppointment', 'webhookMercadoPago']);
  const batch = db.batch();
  batch.set(doc(`mercadoPagoTestAccess/${company}`), {environment: 'test', paidPlan: 'equipe', paidFrom: time(-1), paidUntil: time(1)});
  for (const uid of [company, 'salon-b']) batch.set(doc(`empresa/${uid}`), {proprietariaUid: uid});
  for (const id of ['camila', 'bia', 'clara', 'diana', 'rival']) {
    batch.set(doc(`customer/${id}`), {empresaId: company, rowKey: id, name: id});
  }
  for (const id of ['ana', 'luz', 'closed']) {
    batch.set(doc(`profissional/${id}`), {empresaId: company, rowKey: id, nome: id,
      workWeekConfigured: true, workWeek: id === 'closed' ? [] : Array.from({length: 7}, (_, i) => (i + 1) + '|0:1440')});
  }
  const config = (id, days) => ({empresaId: company, ownerId: company, rowKey: id,
    name: id, active: true, durationMinutes: 30, price: 50,
    ...(days === undefined ? {} : {returnIntervalDays: days})});
  for (const [id, days] of [['lashes', 15], ['nails', 15], ['absent', undefined], ['null', null],
    ['empty', ''], ['zero', 0]]) {
    batch.set(doc(`service/${id}`), config(id, days));
  }
  const expired = appointment('expired', 'camila', 'lashes', -20);
  const today = appointment('today', 'bia', 'lashes', -15);
  const soon = appointment('soon', 'clara', 'lashes', -13);
  const nails = appointment('other-service', 'camila', 'nails', -20);
  const older = appointment('older', 'camila', 'lashes', -21);
  const next = appointment('next-cycle', 'camila', 'lashes', -1, {returnDate: time(50)});
  const noInterval = ['absent', 'null', 'empty', 'zero'].map((id) => appointment(id, 'diana', id, -5));
  for (const row of [expired, today, soon, nails, older, next, ...noInterval]) {
    batch.set(doc(`appointment/${row.rowKey}`), row);
  }
  await batch.commit();

  await t.test('conclusão atômica, datas, serviços independentes e intervalo opcional', async () => {
    const ref = await fetch(`${base}/${pathFor('camila')}`, {headers: {Authorization: auth(company)}});
    assert.equal(ref.status, 404, await ref.text());
    await commit([write('appointment/expired', {status: 'Concluído'})], 403);
    await commit([write(pathFor('camila'), projection(expired, config('lashes', 15)), null)], 403);
    await commit([write('appointment/expired', {status: 'Concluído'}),
      write(pathFor('camila'), {...projection(expired, config('lashes', 15)), dueAt: time(100)}, null)], 403);
    for (const row of [expired, today, soon, nails, older, ...noInterval]) await complete(row);
    assert.equal((await cycle('camila')).dueAt.toMillis(), time(-5).toMillis());
    assert.equal((await cycle('bia')).dueAt.toMillis(), time(0).toMillis());
    assert.equal((await cycle('clara')).dueAt.toMillis(), time(2).toMillis());
    assert.equal((await cycle('camila', 'nails')).lastAppointmentId, nails.rowKey);
    assert.equal((await cycle('camila')).lastAppointmentId, expired.rowKey);
    for (const row of noInterval) assert.equal(await cycle('diana', row.servicoId), undefined);
  });

  await t.test('reserva, cancelamento e falta nativos preservam retorno e disponibilidade', async () => {
    const start = noon(5);
    assert.equal((await reserve('future', 'camila', 'luz', start)).code, 'saved');
    assert.equal(await futureFor('camila'), 'future');
    assert.equal(await futureFor('camila', 'nails'), undefined);
    await commit([write('appointment/future', {status: 'Cancelado'})]);
    assert.equal(await futureFor('camila'), undefined);
    assert.equal((await reserve('future-2', 'camila', 'luz', start)).code, 'saved');
    await commit([write('appointment/future-2', {status: 'Falta'})]);
    assert.equal(await futureFor('camila'), undefined);
    assert.equal((await cycle('camila')).lastAppointmentId, expired.rowKey);
    await commit([write('appointment/future-2', {status: 'Marcado'})], 403);
    await commit([write('appointment/future-2', {start: time(8), status: 'Falta'})], 403);
    await commit([write('appointment/forged', appointment('forged', 'camila', 'lashes', 8), null)], 403);
  });

  await t.test('consultas do aplicativo por salão e janela de retorno', async () => {
    const filter = (fieldPath, op, value) => ({
      fieldFilter: {field: {fieldPath}, op, value: firestoreValue(value)},
    });
    const query = async (collectionId, fields, uid = company) => {
      const result = await fetch(base + ':runQuery', {
        method: 'POST',
        headers: {Authorization: auth(uid), 'Content-Type': 'application/json'},
        body: JSON.stringify({structuredQuery: {
          from: [{collectionId}],
          where: {compositeFilter: {op: 'AND', filters: fields}},
        }}),
      });
      return {status: result.status, data: await result.json()};
    };
    const tenant = filter('empresaId', 'EQUAL', company);
    const result = await query('smartReturn', [tenant, filter('dueAt', 'LESS_THAN', time(3))]);
    assert.equal(result.status, 200, JSON.stringify(result.data));
    assert.equal(result.data.filter((row) => row.document).length, 4);
    const bookings = await query('appointment', [tenant, filter('customerId', 'EQUAL', 'camila'),
      filter('servicoId', 'EQUAL', 'lashes'), filter('status', 'EQUAL', 'Marcado'),
      filter('start', 'GREATER_THAN', time(0))]);
    assert.equal(bookings.status, 200, JSON.stringify(bookings.data));
    for (const collection of ['customer', 'service']) {
      const visible = await query(collection, [tenant]);
      assert.equal(visible.status, 200, JSON.stringify(visible.data));
    }
    assert.equal((await query('smartReturn', [tenant, filter('dueAt', 'LESS_THAN', time(3))], 'salon-b')).status, 403);
  });

  await t.test('contato e adiamento nativos, limites e isolamento', async () => {
    const path = pathFor('camila');
    const contact = {state: 'contacted', contactedAt: time(0), nextProcessAt: time(7),
      pauseCycleId: expired.rowKey};
    const fields = [...Object.keys(contact), 'snoozeUntil'];
    const foreign = appointment('foreign', 'camila', 'lashes', -1, {empresaId: 'salon-b'});
    await doc('appointment/foreign').set(foreign);
    assert.equal((await fetch(`${base}/appointment/foreign`, {headers: {Authorization: auth(company)}})).status, 403);
    await commit([write('appointment/foreign', {status: 'Cancelado'})], 403);
    await commit([write(path, contact, fields)], 403, 'salon-b');
    assert.equal((await fetch(`${base}/${path}`, {headers: {Authorization: auth('salon-b')}})).status, 403);
    await commit([write(path, {...contact, pauseCycleId: 'older'}, fields)], 403);
    await commit([write(path, {...contact, dueAt: time(60)}, [...fields, 'dueAt'])], 403);
    await commit([write(path, {...contact, nextProcessAt: time(30)}, fields)], 403);
    await commit([write(path, contact, fields)]);
    assert.equal((await cycle('camila')).nextProcessAt.toMillis(), time(7).toMillis());
    await commit([write(path, {state: 'snoozed', snoozeUntil: time(11), nextProcessAt: time(11),
      pauseCycleId: expired.rowKey})]);
    assert.equal((await cycle('camila')).dueAt.toMillis(), time(-5).toMillis());
    await commit([write(path, {state: 'snoozed', snoozeUntil: time(-1), nextProcessAt: time(-1),
      pauseCycleId: expired.rowKey})], 403);
  });

  await t.test('configuração prospectiva, geração de desativação e pagamento protegido', async () => {
    await commit([write('service/lashes', {returnIntervalDays: 21})]);
    assert.equal((await cycle('camila')).dueAt.toMillis(), time(-5).toMillis());
    await commit([write('service/lashes', {}, ['returnIntervalDays'])], 403);
    await commit([write('service/lashes', {returnGeneration: 1}, ['returnIntervalDays', 'returnGeneration'])]);
    assert.equal((await doc('service/lashes').get()).get('returnGeneration'), 1);
    await functions.processarRetornosDiarios.run({});
    assert.equal((await cycle('bia')).state, 'disabled');
    await commit([write('service/lashes', {returnIntervalDays: 21})]);
    assert.notEqual((await cycle('camila')).serviceGeneration, (await doc('service/lashes').get()).get('returnGeneration'));
    await commit([write('appointment/next-cycle', {status: 'Concluído', total: 0, paymentDate: time(0)})], 403);
    await complete(next, {paymentDate: time(0)});
    assert.equal((await cycle('camila')).dueAt.toMillis(), time(20).toMillis());
    assert.equal((await cycle('camila')).contactedAt, null);
    assert.equal((await cycle('camila')).snoozeUntil, null);
    assert.equal((await cycle('camila')).serviceGeneration, 1);
    assert.equal((await doc('appointment/next-cycle').get()).get('returnDate').toMillis(), time(50).toMillis());
    await commit([write('appointment/next-cycle', {paymentDate: time(1)})], 403);
  });

  await t.test('rotina pagina elegíveis, respeita agendamento e não regrava pendência', async () => {
    const batch = db.batch();
    for (let index = 0; index < 105; index++) {
      const row = appointment(`page-${index}`, `page-${index}`, 'nails', -20);
      batch.set(doc(pathFor(row.customerId, 'nails')), projection(row, config('nails', 15)));
    }
    batch.set(doc('appointment/booked'), appointment('booked', 'page-0', 'nails', 5));
    const notDue = appointment('not-due', 'page-later', 'nails', 1);
    batch.set(doc(pathFor(notDue.customerId, 'nails')), projection(notDue, config('nails', 15)));
    await batch.commit();
    await functions.processarRetornosDiarios.run({});
    const pending = await db.collection('smartReturn').where('state', '==', 'pending').get();
    assert.equal(pending.docs.filter((row) => row.get('customerId').startsWith('page-')).length, 104);
    assert.equal((await cycle('page-0', 'nails')).state, 'booked');
    assert.equal((await cycle('page-0', 'nails')).nextProcessAt.toMillis(), time(5).toMillis());
    assert.equal((await cycle('page-later', 'nails')).state, 'scheduled');
    const processed = await doc(pathFor('page-1', 'nails')).get();
    await functions.processarRetornosDiarios.run({});
    assert.ok((await doc(pathFor('page-1', 'nails')).get()).updateTime.isEqual(processed.updateTime));
  });

  await t.test('expiração pós-contato e adiamento e proteção transacional original', async () => {
    await doc(pathFor('page-1', 'nails')).update({
      state: 'contacted', contactedAt: time(-7), nextProcessAt: time(0),
    });
    await doc(pathFor('page-2', 'nails')).update({
      state: 'snoozed', snoozeUntil: time(0), nextProcessAt: time(0),
    });
    await functions.processarRetornosDiarios.run({});
    for (const customer of ['page-1', 'page-2']) {
      const current = await cycle(customer, 'nails');
      assert.equal(current.state, 'pending');
      assert.equal(current.nextProcessAt, null);
    }
    const start = noon(35);
    assert.equal((await reserve('closed-time', 'camila', 'closed', start)).code, 'unavailable');
    const attempts = await Promise.all([
      reserve('race-a', 'camila', 'ana', start), reserve('race-b', 'rival', 'ana', start),
    ]);
    assert.deepEqual(attempts.map((result) => result.code).sort(), ['saved', 'unavailable']);
    const [id, customer] = attempts[0].code === 'saved' ? ['race-a', 'camila'] : ['race-b', 'rival'];
    assert.equal((await reserve(id, customer, 'ana', start)).code, 'saved');
  });
});
