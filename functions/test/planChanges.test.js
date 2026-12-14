const assert = require('node:assert/strict');
const {test} = require('node:test');
const admin = require('firebase-admin');
const {getFirestore} = require('firebase-admin/firestore');
const {createSubscription, handleEvent, effectivePlan} = require('../mercadoPagoTest/subscriptions');
const {ProviderError} = require('../mercadoPagoTest/provider');

if (!/^127\.0\.0\.1:\d+$/.test(process.env.FIRESTORE_EMULATOR_HOST ?? '')) throw Error('Use the local emulator.');
const projectId = 'demo-smart-returns';
const sellerId = '111001', applicationId = '111002', buyerId = '111003';
const day = 86400000;
let clock = Date.parse('2026-01-10T15:00:00Z');
const first = clock - day;
const renewal = Date.parse('2026-02-09T15:00:00Z');
const subsequent = Date.parse('2026-03-09T15:00:00Z');
const fourth = Date.parse('2026-04-09T15:00:00Z');
const iso = (value) => new Date(value).toISOString();
const dbApp = admin.initializeApp({projectId}, 'plan-changes');
const db = getFirestore(dbApp);
const subscriptions = new Map(), invoices = new Map(), payments = new Map();
const posts = [], puts = [];
let disconnected = '', batchInvoiceAtPut;

const backend = {db, api, now: () => clock, settings: {sellerId, applicationId, backUrl: 'https://example.test/retorno'}};
const call = (uid, data) => createSubscription(backend, {auth: {uid}, data});
const event = (topic, resource) => handleEvent(backend, {topic, resource});
const preview = (uid, plan) => call(uid, {operation: 'previewPlanChange', plan});
const apply = (uid, changeToken) => call(uid, {operation: 'applyPlanChange', changeToken});
const details = (uid) => call(uid, {operation: 'details'});
const view = async (uid) => (await db.doc('mercadoPagoTestAccess/'+uid).get()).data();
const load = async (sub) => (await db.doc('mercadoPagoTestAttempts/'+sub.external_reference).get()).data();

async function api(path, payload, key, method) {
  if (path === '/users/me') return {id: sellerId, site_id: 'MLB', tags: ['test_user']};
  if (path === '/preapproval') {
    posts.push(payload);
    const id = 'switch-' + posts.length;
    const sub = {id, collector_id: sellerId, application_id: applicationId, payer_id: buyerId,
      ...payload, version: 0, payment_method_id: 'visa', next_payment_date: iso(renewal),
      last_modified: iso(clock), init_point: 'https://www.mercadopago.com.br/subscriptions/checkout?preapproval_id='+id};
    subscriptions.set(id, sub);
    return structuredClone(sub);
  }
  if (path.startsWith('/preapproval/')) {
    const sub = subscriptions.get(path.split('/').pop());
    if (method === 'PUT') {
      assert.equal(Object.keys(payload).length, 1);
      assert.deepEqual(Object.keys(payload.auto_recurring), ['transaction_amount']);
      assert.match(key, /^[a-f0-9-]+$/);
      puts.push({id: sub.id, key, cents: payload.auto_recurring.transaction_amount});
      if (disconnected === 'before') throw Error('Synthetic transport timeout before commit');
      if (disconnected === 'refused') throw new ProviderError(400);
      if (batchInvoiceAtPut) {
        batchInvoiceAtPut(sub);
        batchInvoiceAtPut = null;
      }
      sub.auto_recurring.transaction_amount = payload.auto_recurring.transaction_amount;
      sub.version++;
      sub.last_modified = iso(clock);
      if (disconnected === 'after') throw Error('Synthetic transport timeout after commit');
    }
    return structuredClone(sub);
  }
  if (path.startsWith('/authorized_payments/search?')) {
    const params = new URL(path, 'https://example.test').searchParams;
    const all = [...invoices.values()].filter(row => row.preapproval_id === params.get('preapproval_id'));
    const offset = Number(params.get('offset'));
    const limit = Number(params.get('limit'));
    return {paging: {offset, limit, total: all.length}, results: structuredClone(all.slice(offset, offset + limit))};
  }
  if (path.startsWith('/authorized_payments/')) return structuredClone(invoices.get(path.split('/').pop()));
  if (path.startsWith('/v1/payments/')) return structuredClone(payments.get(path.split('/').pop()));
  throw Error('Unexpected test provider path');
}

function invoice(sub, id, created, debit, amount, status = 'scheduled') {
  const row = {id, date_created: iso(created), debit_date: iso(debit), last_modified: iso(clock),
    transaction_amount: amount, preapproval_id: sub.id, currency_id: 'BRL', status, external_reference: sub.external_reference};
  invoices.set(id, row);
  return row;
}
async function pay(row, status = 'approved', paymentAmount = row.transaction_amount) {
  const paymentId = String(Number(row.id) + 20000);
  row.status = 'processed';
  row.payment = {id: paymentId, status};
  row.last_modified = iso(clock);
  payments.set(paymentId, {id: paymentId, payer: {id: buyerId}, collector_id: sellerId, currency_id: 'BRL',
    transaction_amount: paymentAmount, status, captured: status === 'approved', transaction_amount_refunded: 0,
    date_approved: iso(clock), date_last_updated: iso(clock)});
  await event('subscription_authorized_payment', row.id);
}
async function fixture(uid, id) {
  await db.doc('empresa/'+uid).set({proprietariaUid: uid});
  await db.doc('mercadoPagoTestTenants/'+uid).set({testOnly: true, enabled: true, buyerId, buyerEmail: 'sandbox@testuser.com'});
  const savedClock = clock;
  clock = first;
  const checkout = await call(uid, {plan: 'pro'});
  clock = savedClock;
  const sub = subscriptions.get(new URL(checkout.checkoutUrl).searchParams.get('preapproval_id'));
  sub.status = 'authorized';
  sub.version++;
  await event('subscription_preapproval', sub.id);
  const original = invoice(sub, id, first, first, 19.9);
  await pay(original);
  assert.equal(effectivePlan(await view(uid), clock), 'pro');
  return {sub, original};
}

async function allowedCreateExtra(uid) {
  const now = Math.floor(Date.now() / 1000);
  const claims = {sub: uid, user_id: uid, aud: projectId, iss: 'https://securetoken.google.com/'+projectId,
    iat: now - 15, exp: now + 3600, firebase: {sign_in_provider: 'custom'}};
  const token = [{alg: 'none'}, claims].map(v => Buffer.from(JSON.stringify(v)).toString('base64url')).join('.')+'.';
  const id = uid+'-extra';
  const response = await fetch('http://'+process.env.FIRESTORE_EMULATOR_HOST+'/v1/projects/'+projectId+
    '/databases/(default)/documents/profissional?documentId='+id,
  {method: 'POST', headers: {Authorization: 'Bearer '+token, 'Content-Type': 'application/json'},
    body: JSON.stringify({fields: {nome: {stringValue: 'Equipe fictícia'}, rowKey: {stringValue: id}, empresaId: {stringValue: uid}}})});
  return response.status;
}

test('Mudança de valor na assinatura existente', async t => {
  const uid = 'plan-adjustments';
  const {sub, original} = await fixture(uid, '7901');
  const originalPayment = db.doc('mercadoPagoTestPayments/27901');
  const ledgerBefore = (await originalPayment.get()).data();
  let issued;

  await t.test('a cotação é isolada e exige nova confirmação se a cobrança for gerada', async () => {
    await assert.rejects(preview('outsider', 'equipe'), {code: 'permission-denied'});
    await assert.rejects(apply(uid, 'invalid-token'), {code: 'failed-precondition'});
    const quote = await preview(uid, 'equipe');
    assert.match(quote.changeSummary, /39,90/);
    assert.match(quote.changeSummary, /09\/02\/2026/);
    assert.equal(puts.length, 0);
    issued = invoice(sub, '7902', clock - 1, renewal, 19.9);
    await assert.rejects(apply(uid, quote.changeToken), {code: 'failed-precondition'});
    assert.equal(puts.length, 0);
  });

  await t.test('upgrade preserva assinatura, cartão, renovação e validade com cortesia limitada', async () => {
    const quote = await preview(uid, 'equipe');
    assert.match(quote.changeSummary, /19,90/);
    assert.match(quote.changeSummary, /39,90/);
    const settled = await Promise.allSettled([apply(uid, quote.changeToken), apply(uid, quote.changeToken)]);
    assert.ok(settled.some(result => result.status === 'fulfilled'));
    assert.equal(puts.length, 1);
    assert.equal(posts.length, 1);
    assert.equal(puts[0].id, sub.id);
    assert.equal(puts[0].cents, 39.9);
    assert.equal(sub.payment_method_id, 'visa');
    assert.equal(sub.next_payment_date, iso(renewal));
    const data = await view(uid);
    assert.equal(data.paidPlan, 'pro');
    assert.equal(data.paidUntil.toMillis(), renewal);
    assert.equal(data.courtesyUntil.toMillis(), renewal);
    assert.equal(effectivePlan(data, clock), 'equipe');
    assert.equal(effectivePlan(data, renewal), 'gratuito');
    assert.equal((await apply(uid, quote.changeToken)).changeState, 'awaiting');
    assert.equal(puts.length, 1);
    await pay(original);
    assert.deepEqual((await originalPayment.get()).data(), ledgerBefore);
    await assert.rejects(preview(uid, 'pro'), {code: 'failed-precondition'});
  });

  await t.test('a cobrança Pro já emitida renova só o Pro e não reabre a cortesia', async () => {
    clock = renewal;
    sub.next_payment_date = iso(subsequent);
    await pay(issued);
    assert.equal(effectivePlan(await view(uid), clock), 'pro');
    assert.equal((await view(uid)).paidUntil.toMillis(), subsequent);
    assert.equal((await details(uid)).changeState, 'awaiting');
    await assert.rejects(preview(uid, 'pro'), {code: 'failed-precondition'});
    await assert.rejects(preview(uid, 'equipe'), {code: 'failed-precondition'});
    assert.equal(puts.length, 1);
  });

  await t.test('só uma cobrança Equipe válida consolida a alteração', async () => {
    clock = subsequent;
    const unexpected = invoice(sub, '7903', subsequent - day, subsequent, 19.9);
    await pay(unexpected);
    assert.equal((await details(uid)).changeState, 'awaiting');
    const proper = invoice(sub, '7904', subsequent - day, subsequent, 39.9);
    await pay(proper, 'approved', 19.9);
    assert.equal((await details(uid)).changeState, 'awaiting');
    await pay(proper, 'rejected');
    assert.equal((await details(uid)).changeState, 'awaiting');
    ++clock;
    await pay(proper);
    assert.equal((await details(uid)).changeState, null);
    assert.equal(effectivePlan(await view(uid), clock), 'equipe');
    assert.equal((await view(uid)).paidUntil.toMillis(), fourth);
    await pay(proper);
    assert.equal((await view(uid)).paidUntil.toMillis(), fourth);
  });

  await t.test('downgrade mantém Equipe até cobrança Pro válida e preserva histórico', async () => {
    sub.next_payment_date = iso(fourth);
    const quote = await preview(uid, 'pro');
    assert.match(quote.changeSummary, /19,90/);
    assert.match(quote.changeSummary, /09\/04\/2026/);
    await apply(uid, quote.changeToken);
    assert.equal(puts.length, 2);
    assert.equal(posts.length, 1);
    assert.equal(effectivePlan(await view(uid), clock), 'equipe');
    assert.equal((await view(uid)).paidUntil.toMillis(), fourth);
    assert.equal(sub.next_payment_date, iso(fourth));
    clock = fourth - day;
    const proRenewal = invoice(sub, '7905', fourth - day, clock, 19.9);
    await pay(proRenewal);
    assert.equal(effectivePlan(await view(uid), clock), 'equipe');
    assert.equal((await details(uid)).paidUntil, fourth);
    assert.equal((await view(uid)).nextPaidFrom.toMillis(), fourth);
    assert.equal((await details(uid)).canChangePlan, false);
    clock = fourth;
    assert.equal(effectivePlan(await view(uid), clock), 'pro');
    assert.equal((await details(uid)).changeState, null);
    assert.equal((await details(uid)).canChangePlan, true);
    assert.deepEqual((await originalPayment.get()).data(), ledgerBefore);
  });
});

test('Falhas ambíguas e estado recuperável sem nova cobrança', async t => {
  clock = Date.parse('2026-01-10T15:00:00Z');
  const uid = 'plan-recovery';
  const {sub} = await fixture(uid, '7920');

  await t.test('erro antes de alterar exige nova confirmação e erro após alterar é conciliado pelo webhook', async () => {
    disconnected = 'before';
    const quote = await preview(uid, 'equipe');
    const number = puts.length;
    await assert.rejects(apply(uid, quote.changeToken), {code: 'unavailable'});
    await assert.rejects(preview(uid, 'pro'), {code: 'unavailable'});
    await assert.rejects(apply(uid, quote.changeToken), {code: 'unavailable'});
    assert.equal(puts.length, number + 1);
    assert.equal(effectivePlan(await view(uid), clock), 'pro');

    clock += 76000;
    const recovered = await preview(uid, 'equipe');
    assert.notEqual(recovered.changeToken, quote.changeToken);
    await assert.rejects(apply(uid, quote.changeToken), {code: 'failed-precondition'});
    // Covers issuance between the preflight and the PUT.
    batchInvoiceAtPut = (entry) => invoice(entry, '7921', clock, renewal, 19.9);
    disconnected = 'after';
    await assert.rejects(apply(uid, recovered.changeToken), {code: 'unavailable'});
    assert.equal(effectivePlan(await view(uid), clock), 'pro');
    await event('subscription_preapproval', sub.id);
    disconnected = '';
    assert.equal(effectivePlan(await view(uid), clock), 'equipe');
    assert.equal((await apply(uid, recovered.changeToken)).changeState, 'awaiting');
    assert.equal(puts.at(-1).key, puts.at(-2).key);
    assert.equal((await load(sub)).rateChanges.length, 1);
    clock = renewal;
    await pay(invoices.get('7921'));
    assert.equal(effectivePlan(await view(uid), clock), 'pro');
  });

  await t.test('erro definitivo não concede acesso e não impede uma nova cotação', async () => {
    clock = Date.parse('2026-01-10T15:00:00Z');
    const uid = 'plan-refused';
    const {sub} = await fixture(uid, '7930');
    disconnected = 'refused';
    const quote = await preview(uid, 'equipe');
    await assert.rejects(apply(uid, quote.changeToken), {code: 'failed-precondition'});
    assert.equal((await load(sub)).planChange.state, 'declined');
    assert.equal(effectivePlan(await view(uid), clock), 'pro');
    disconnected = '';
    assert.ok((await preview(uid, 'equipe')).changeToken);
  });
});

test('Cancelar e reassinar Pro não reinicia a cortesia Equipe', async () => {
  clock = Date.parse('2026-01-10T15:00:00Z');
  const uid = 'no-repeat-courtesy';
  const {sub} = await fixture(uid, '7940');
  const quote = await preview(uid, 'equipe');
  await apply(uid, quote.changeToken);
  assert.equal(effectivePlan(await view(uid), clock), 'equipe');
  sub.status = 'cancelled';
  sub.version++;
  await event('subscription_preapproval', sub.id);
  clock = renewal;
  const second = await call(uid, {plan: 'pro'});
  const next = subscriptions.get(new URL(second.checkoutUrl).searchParams.get('preapproval_id'));
  assert.notEqual(next.id, sub.id);
  next.status = 'authorized';
  next.version++;
  next.next_payment_date = iso(subsequent);
  await pay(invoice(next, '7941', clock, clock, 19.9));
  clock += day;
  await pay(invoice(sub, '7942', clock, clock, 39.9));
  assert.equal(effectivePlan(await view(uid), clock), 'pro');
  assert.equal((await view(uid)).paidUntil.toMillis(), subsequent);
  assert.equal((await db.doc('mercadoPagoTestPayments/27942').get()).get('amountCents'), 3990);
  const repeated = await preview(uid, 'equipe');
  assert.match(repeated.changeSummary, /cortesia já foi usada/);
  await apply(uid, repeated.changeToken);
  assert.equal(effectivePlan(await view(uid), clock), 'pro');
  assert.equal((await details(uid)).changeState, 'awaiting');
});

test('Regras autorizam recursos Equipe só dentro da cortesia', async () => {
  const {Timestamp} = require('firebase-admin/firestore');
  const now = Date.now();
  for (const [uid, offset] of [['rules-courtesy', 600000], ['rules-expiry', -600000]]) {
    await db.doc('empresa/'+uid).set({nome: uid, proprietariaUid: uid});
    await db.doc('mercadoPagoTestAccess/'+uid).set({environment: 'test', paidPlan: 'pro',
      paidFrom: Timestamp.fromMillis(now - day), paidUntil: Timestamp.fromMillis(now + day),
      courtesyUntil: Timestamp.fromMillis(now + offset)});
  }
  assert.equal(await allowedCreateExtra('rules-courtesy'), 200);
  assert.equal(await allowedCreateExtra('rules-expiry'), 403);
  const uid = 'rules-scheduled-pro';
  await db.doc('empresa/'+uid).set({nome: uid, proprietariaUid: uid});
  await db.doc('mercadoPagoTestAccess/'+uid).set({environment: 'test', paidPlan: 'equipe',
    paidFrom: Timestamp.fromMillis(now - day), paidUntil: Timestamp.fromMillis(now - 1000),
    nextPaidPlan: 'pro', nextPaidFrom: Timestamp.fromMillis(now - 1000), nextPaidUntil: Timestamp.fromMillis(now + day)});
  assert.equal(await allowedCreateExtra(uid), 403);
});
test.after(() => dbApp.delete());
