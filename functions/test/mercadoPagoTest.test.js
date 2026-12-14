const {test, after} = require('node:test');
const assert = require('node:assert/strict');
const {createHmac} = require('node:crypto');
const admin = require('firebase-admin');
const {getFirestore} = require('firebase-admin/firestore');
const {createSubscription, handleEvent, effectivePlan} = require('../mercadoPagoTest/subscriptions');
const {validWebhook} = require('../mercadoPagoTest/provider');
const {returnPage} = require('../mercadoPagoTest/returnPage');

if (!/^127\.0\.0\.1:\d+$/.test(process.env.FIRESTORE_EMULATOR_HOST ?? '')) {
  throw new Error('Use a local Firestore emulator.');
}
const project = 'demo-smart-returns';
const app = admin.initializeApp({projectId: project}, 'mercado-pago-test');
const db = getFirestore(app);
const pro = 'mp-pro';
const team = 'mp-team';
const outside = 'real-company-fixture';
const badOwner = 'mp-wrong-owner';
const sellerId = '117001';
const applicationId = '117002';
const buyerId = '117003';
const backend = {
  db, settings: {sellerId, applicationId, backUrl: 'https://example.test/retorno'},
  now: () => clock, api,
};
let clock = Date.parse('2026-01-31T15:00:00Z');
let sandbox = true;
let loseResponse = false;
let posts = 0;
const subscriptions = new Map();
const invoices = new Map();
const payments = new Map();
const charge = (who, plan, expected = backend) => createSubscription(expected, {auth: {uid: who}, data: {plan}});
const attempt = (alias) => db.collection('mercadoPagoTestAttempts').doc(alias);
const access = (uid) => db.collection('mercadoPagoTestAccess').doc(uid);
const observe = async (uid) => (await access(uid).get()).data();
const event = (topic, resource) => handleEvent(backend, {topic, resource});
const confirm = (uid, attemptId) => createSubscription(backend, {
  auth: {uid}, data: {operation: 'confirmCheckout', attemptId},
});
const details = (uid) => createSubscription(backend, {auth: {uid}, data: {operation: 'details'}});
const subIdFrom = (data) => new URL(data.checkoutUrl).searchParams.get('preapproval_id');

async function api(path, data, requestId, method) {
  if (path === '/users/me') return {id: sellerId, site_id: 'MLB', tags: sandbox ? ['test_user'] : []};
  if (path === '/preapproval') {
    ++posts;
    assert.equal(data.status, 'pending');
    assert.equal(data.payer_email, 'fixture@testuser.com');
    assert.equal(data.auto_recurring.frequency, 1);
    assert.equal(data.auto_recurring.frequency_type, 'months');
    assert.equal(data.auto_recurring.currency_id, 'BRL');
    assert.ok(!Object.hasOwn(data, 'card_token_id'));
    const id = 'aa' + posts;
    const response = {id, collector_id: sellerId, application_id: applicationId,
      payer_id: buyerId, ...data, version: 0,
      init_point: `https://www.mercadopago.com.br/subscriptions/checkout?preapproval_id=${id}`};
    subscriptions.set(id, response);
    if (loseResponse) throw new Error('Synthetic timeout after POST');
    return response;
  }
  if (path.startsWith('/preapproval/')) {
    const sub = subscriptions.get(path.split('/').pop());
    if (method === 'PUT') {
      assert.deepEqual(data, {status: 'cancelled'});
      sub.status = 'cancelled';
      ++sub.version;
    }
    return sub;
  }
  if (path.startsWith('/authorized_payments/search?')) {
    const paymentId = path.split('=').pop();
    return {results: [...invoices.values()].filter(row => row.payment.id === paymentId)};
  }
  if (path.startsWith('/authorized_payments/')) return invoices.get(path.split('/').pop());
  if (path.startsWith('/v1/payments/')) return payments.get(path.split('/').pop());
  throw new Error('Unexpected mocked request');
}

function invoice(sub, id, debit, status, version = debit) {
  const paymentId = String(Number(id) + 1000);
  const amount = sub.auto_recurring.transaction_amount;
  invoices.set(id, {
    id, preapproval_id: sub.id, external_reference: sub.external_reference,
    transaction_amount: amount, currency_id: 'BRL', debit_date: new Date(debit).toISOString(),
    last_modified: new Date(version).toISOString(), status: 'processed', payment: {id: paymentId, status},
  });
  payments.set(paymentId, {
    id: paymentId, payer: {id: buyerId}, collector_id: sellerId, transaction_amount: amount,
    status, currency_id: 'BRL', captured: status === 'approved', transaction_amount_refunded: 0,
    date_approved: status === 'approved' ? new Date(version).toISOString() : null,
    date_last_updated: new Date(version).toISOString(),
  });
  return paymentId;
}

function jwt(uid) {
  const now = Math.floor(Date.now() / 1000);
  const body = {sub: uid, user_id: uid, aud: project, iat: now - 30, exp: now + 3600,
    iss: `https://securetoken.google.com/${project}`, firebase: {sign_in_provider: 'custom'}};
  return 'Bearer ' + [{alg: 'none', typ: 'JWT'}, body]
    .map(x => Buffer.from(JSON.stringify(x)).toString('base64url')).join('.') + '.';
}

after(() => app.delete());

test('Checkout e acesso de assinaturas Mercado Pago em ambiente isolado', async (t) => {
  const tenantDoc = (uid) => db.collection('mercadoPagoTestTenants').doc(uid);
  const companyDoc = (uid) => db.collection('empresa').doc(uid);
  for (const uid of [pro, team, outside, badOwner, 'mp-lost', 'mp-no-version']) {
    await companyDoc(uid).set({proprietariaUid: uid === badOwner ? outside : uid});
    if (uid !== outside) await tenantDoc(uid).set({enabled: true, testOnly: true,
      buyerId, buyerEmail: 'fixture@testuser.com'});
  }

  let proSub;
  let teamSub;
  await t.test('Gratuito, Pro e Equipe, preços no servidor e proteção contra duplicidade', async () => {
    assert.deepEqual(await charge(pro, 'gratuito'), {environment: 'test', plan: 'gratuito',
      currency: 'BRL', amountCents: 0, professionals: 1, monthlyBookings: 30,
      checkoutUrl: null, effectivePlan: 'gratuito', effectiveLimits: {professionals: 1, monthlyBookings: 30}});
    await assert.rejects(createSubscription(backend, {auth: {uid: pro}, data: {plan: 'pro', amount: 1}}),
      {code: 'invalid-argument'});
    await assert.rejects(charge(outside, 'pro'), {code: 'permission-denied'});
    await assert.rejects(charge(badOwner, 'pro'), {code: 'permission-denied'});
    sandbox = false;
    await assert.rejects(charge(pro, 'pro'), {code: 'failed-precondition'});
    sandbox = true;
    assert.equal(posts, 0);
    const parallel = await Promise.allSettled([charge(pro, 'pro'), charge(pro, 'pro')]);
    const accepted = parallel.find(result => result.status === 'fulfilled').value;
    assert.equal(posts, 1);
    assert.equal(accepted.amountCents, 1990);
    assert.equal(accepted.professionals, 1);
    assert.equal((await charge(pro, 'pro')).checkoutUrl, accepted.checkoutUrl);
    await assert.rejects(charge(pro, 'equipe'), {code: 'already-exists'});
    proSub = subscriptions.get(subIdFrom(accepted));
    assert.equal(accepted.attemptId, proSub.external_reference);
    assert.equal((await charge(pro, 'pro')).attemptId, accepted.attemptId);
    assert.equal((await details(pro)).attemptId, accepted.attemptId);
    assert.deepEqual(await confirm(pro, accepted.attemptId), {confirmed: false});
    const equipo = await charge(team, 'equipe');
    assert.equal(equipo.amountCents, 3990);
    assert.equal(equipo.professionals, null);
    assert.equal(equipo.monthlyBookings, null);
    teamSub = subscriptions.get(subIdFrom(equipo));
    assert.equal(teamSub.auto_recurring.transaction_amount, 39.9);
    assert.equal(await observe(pro), undefined);
  });

  await t.test('timeout ambíguo não envia um segundo POST', async () => {
    loseResponse = true;
    await assert.rejects(charge('mp-lost', 'pro'), {code: 'unavailable'});
    loseResponse = false;
    await assert.rejects(charge('mp-lost', 'pro'), {code: 'already-exists'});
    const lost = subscriptions.get('aa' + posts);
    await event('subscription_preapproval', lost.id);
    assert.ok((await charge('mp-lost', 'pro')).checkoutUrl);
    assert.equal(posts, 3);
  });

  await t.test('autorização sem cobrança, recusa, valor indevido e pagamento aprovado', async () => {
    proSub.status = 'authorized';
    proSub.version = 1;
    await event('subscription_preapproval', proSub.id);
    assert.equal(effectivePlan(await observe(pro), clock), 'gratuito');
    invoice(proSub, '5101', clock, 'rejected');
    await event('subscription_authorized_payment', '5101');
    const rejectedDetails = await details(pro);
    assert.equal(rejectedDetails.lastChargeStatus, 'rejected');
    assert.equal(rejectedDetails.chargeRevision, Number(clock));
    assert.deepEqual(await confirm(pro, proSub.external_reference), {confirmed: false});
    assert.equal(effectivePlan(await observe(pro), clock), 'gratuito');
    const payment = invoice(proSub, '5101', clock, 'approved', ++clock);
    payments.get(payment).transaction_amount = 1;
    await event('payment', payment);
    assert.equal(effectivePlan(await observe(pro), clock), 'gratuito');
    payments.get(payment).transaction_amount = 19.9;
    await event('payment', payment);
    assert.equal(effectivePlan(await observe(pro), clock), 'pro');
    assert.deepEqual((await charge(pro, 'gratuito')).effectiveLimits, {professionals: 1, monthlyBookings: null});
    assert.equal((await observe(pro)).paidUntil.toMillis(), Date.parse('2026-02-28T15:00:00Z'));
    const teamPayment = invoice(teamSub, '5201', clock, 'approved');
    teamSub.status = 'authorized';
    teamSub.version++;
    await event('payment', teamPayment);
    assert.equal(effectivePlan(await observe(team), clock), 'equipe');
  });

  await t.test('confirmação única após pagamento, inclusive em duas abas simultâneas', async () => {
    const ref = proSub.external_reference;
    await assert.rejects(confirm(outside, ref), {code: 'permission-denied'});
    assert.deepEqual(await confirm(team, ref), {confirmed: false});
    await assert.rejects(charge(pro, 'equipe'), {code: 'already-exists'});
    assert.equal((await details(pro)).lastChargeStatus, 'approved');
    const outcomes = await Promise.all([confirm(pro, ref), confirm(pro, ref)]);
    assert.deepEqual(outcomes.map(v => v.confirmed).sort(), [false, true]);
    assert.deepEqual(await confirm(pro, ref), {confirmed: false});
    assert.deepEqual(await confirm(team, teamSub.external_reference), {confirmed: true});
  });

  await t.test('cancelamento da renovação mantém o Equipe pago até o vencimento', async () => {
    const before = await observe(team);
    await assert.rejects(createSubscription(backend, {
      auth: {uid: outside}, data: {operation: 'cancel'},
    }), {code: 'permission-denied'});
    assert.deepEqual(await createSubscription(backend, {
      auth: {uid: team}, data: {operation: 'cancel'},
    }), {subscriptionStatus: 'cancelled'});
    await event('subscription_preapproval', teamSub.id);
    const cancelled = await observe(team);
    assert.equal(cancelled.subscriptionStatus, 'cancelled');
    assert.ok(cancelled.paidUntil.isEqual(before.paidUntil));
    assert.equal(effectivePlan(cancelled, clock), 'equipe');
    assert.equal(effectivePlan(cancelled, cancelled.paidUntil.toMillis()), 'gratuito');
  });

  await t.test('renovação, duplicidade, pausa e cancelamento fora de ordem', async () => {
    clock = Date.parse('2026-02-28T15:00:00Z');
    const paymentId = invoice(proSub, '5102', clock, 'approved');
    await event('subscription_authorized_payment', '5102');
    const renewed = await access(pro).get();
    assert.equal(renewed.get('paidUntil').toMillis(), Date.parse('2026-03-28T15:00:00Z'));
    await event('payment', paymentId);
    assert.ok((await access(pro).get()).updateTime.isEqual(renewed.updateTime));
    proSub.status = 'paused'; proSub.version = 2;
    await event('subscription_preapproval', proSub.id);
    proSub.status = 'cancelled'; proSub.version = 3;
    await event('subscription_preapproval', proSub.id);
    proSub.status = 'authorized'; proSub.version = 1;
    await event('subscription_preapproval', proSub.id);
    await event('subscription_authorized_payment', '5101');
    const state = await observe(pro);
    assert.equal(state.subscriptionStatus, 'cancelled');
    assert.equal(state.paidUntil.toMillis(), renewed.get('paidUntil').toMillis());
    assert.equal(effectivePlan(state, clock), 'pro');
    assert.equal(effectivePlan(state, state.paidUntil.toMillis()), 'gratuito');
    assert.equal((await attempt(proSub.external_reference).collection('invoices').get()).size, 2);
    assert.deepEqual((await companyDoc(pro).get()).data(), {proprietariaUid: pro});
  });

  await t.test('last_modified ordena assinatura sem version e a cobrança independe da ordenação', async () => {
    const checkout = await charge('mp-no-version', 'pro');
    const sub = subscriptions.get(subIdFrom(checkout));
    delete sub.version;
    sub.status = 'authorized';
    const approved = clock;
    const paymentId = invoice(sub, '5301', approved, 'approved');
    const fullInvoice = invoices.get('5301');
    payments.get(paymentId).external_reference = sub.external_reference;
    invoices.delete('5301');
    await assert.rejects(event('payment', paymentId), /not yet correlated/);
    invoices.set('5301', fullInvoice);

    await assert.rejects(event('subscription_authorized_payment', '5301'), /ordering metadata/);
    const granted = await access('mp-no-version').get();
    assert.equal(granted.get('paidPlan'), 'pro');
    assert.equal(granted.get('subscriptionStatus'), null);
    sub.last_modified = new Date(++clock).toISOString();
    await event('subscription_authorized_payment', '5301');
    const reconciled = await access('mp-no-version').get();
    assert.equal(reconciled.get('subscriptionStatus'), 'authorized');
    assert.equal(reconciled.get('lastChargeStatus'), 'approved');
    assert.ok(reconciled.get('paidUntil').isEqual(granted.get('paidUntil')));
    await event('payment', paymentId);
    assert.ok((await access('mp-no-version').get()).updateTime.isEqual(reconciled.updateTime));

    sub.status = 'paused';
    sub.last_modified = new Date(++clock).toISOString();
    await event('subscription_preapproval', sub.id);
    sub.status = 'authorized';
    sub.last_modified = new Date(approved).toISOString();
    await event('subscription_preapproval', sub.id);
    assert.equal((await observe('mp-no-version')).subscriptionStatus, 'paused');
  });

  await t.test('Firestore proíbe edição do acesso e leitura entre empresas', async () => {
    const docs = `http://${process.env.FIRESTORE_EMULATOR_HOST}/v1/projects/${project}/databases/(default)/documents`;
    const url = `${docs}/mercadoPagoTestAccess/${pro}`;
    const get = (uid, target = url) => fetch(target, {headers: {Authorization: jwt(uid)}});
    assert.equal((await get(pro)).status, 200);
    assert.equal((await get(team)).status, 403);
    assert.equal((await get(pro, `${docs}/mercadoPagoTestAttempts/${proSub.external_reference}`)).status, 403);
    const change = await fetch(url + '?updateMask.fieldPaths=paidPlan', {method: 'PATCH',
      headers: {Authorization: jwt(pro), 'Content-Type': 'application/json'},
      body: JSON.stringify({fields: {paidPlan: {stringValue: 'equipe'}}})});
    assert.equal(change.status, 403);
  });

  await t.test('assinatura oficial do webhook valida o recurso da URL', () => {
    const secret = 'local-mock-signature';
    const ts = '1769871600000';
    const key = 'request-test-1';
    const sig = createHmac('sha256', secret).update(`id:aa1;request-id:${key};ts:${ts};`).digest('hex');
    const request = {method: 'POST', originalUrl: '/?data.id=AA1',
      body: {data: {id: 'AA1'}, type: 'subscription_preapproval'},
      get: name => ({'x-request-id': key, 'x-signature': `ts=${ts},v1=${sig}`})[name]};
    assert.deepEqual(validWebhook(request, secret), {resource: 'AA1', topic: 'subscription_preapproval'});
    assert.equal(validWebhook(request, 'wrong'), null);
    request.body.data.id = 'aa2';
    assert.equal(validWebhook(request, secret), null);
  });
});


test('Página de retorno usa uma URL configurada ou mostra orientação sem confirmar o pagamento', () => {
  const response = () => ({
    headers: {}, set(name, value) { Object.assign(this.headers, typeof name === 'string' ? {[name]: value} : name); return this; },
    type(mime) { this.mime = mime; return this; },
    send(html) { this.html = html; return this; },
    redirect(code, url) { this.code = code; this.url = url; return this; },
  });
  for (const url of ['', 'javascript:alert(1)', 'http://app.example/planos',
    'https://user@app.example/planos', 'https://app.example/checkout']) {
    const result = returnPage(response(), url);
    assert.equal(result.mime, 'html');
    assert.match(result.html, /Volte para a Schema Agenda/);
    assert.match(result.html, /Voltar ao aplicativo/);
    assert.match(result.headers['Content-Security-Policy'], /script-src 'sha256-/);
    assert.equal(result.headers['Cache-Control'], 'no-store');
    assert.doesNotMatch(result.html, /cloudfunctions\.net/);
  }
  const target = 'https://app.example/session/#/planos';
  const result = returnPage(response(), target);
  assert.equal(result.code, 303);
  assert.equal(result.url, target);
  assert.equal(result.headers['Referrer-Policy'], 'no-referrer');
});
