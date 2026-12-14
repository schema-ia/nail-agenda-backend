const {randomUUID} = require('node:crypto');
const {Timestamp} = require('firebase-admin/firestore');
const {HttpsError} = require('firebase-functions/v2/https');
const {id, numberId, cents, verifiedSeller, checkoutUrl} = require('./provider');

const plans = Object.freeze({
  gratuito: {amountCents: 0, professionals: 1, monthlyBookings: 30},
  pro: {amountCents: 1990, professionals: 1, monthlyBookings: null},
  equipe: {amountCents: 3990, professionals: 5, monthlyBookings: null},
});
const currency = 'BRL';
const states = new Set(['pending', 'authorized', 'paused', 'cancelled']);
const recurring = {frequency: 1, frequency_type: 'months', currency_id: currency};
const time = (value) => typeof value === 'string' ? Date.parse(value) : NaN;
const stamp = (ms) => Timestamp.fromMillis(ms);

function refs(db, empresaId) {
  return {
    tenant: db.collection('mercadoPagoTestTenants').doc(empresaId),
    company: db.collection('empresa').doc(empresaId),
    access: db.collection('mercadoPagoTestAccess').doc(empresaId),
  };
}

function validTenant(tenant, company, uid) {
  return company?.proprietariaUid === uid && tenant?.enabled === true &&
    tenant.testOnly === true && numberId(tenant.buyerId) &&
    typeof tenant.buyerEmail === 'string' && /^[^@\s]+@testuser\.com$/i.test(tenant.buyerEmail);
}

function paidThrough(debit) {
  // Billing timestamps are interpreted in São Paulo local time (UTC-03).
  const offset = 3 * 3600000;
  const date = new Date(debit - offset);
  const day = date.getUTCDate();
  date.setUTCDate(1);
  date.setUTCMonth(date.getUTCMonth() + 1);
  const last = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 0)).getUTCDate();
  date.setUTCDate(Math.min(day, last));
  return date.valueOf() + offset;
}

function effectivePlan(access, now) {
  return access?.paidUntil?.toMillis() > now && access.paidFrom?.toMillis() <= now &&
    Object.hasOwn(plans, access.paidPlan) ? access.paidPlan : 'gratuito';
}

function validSubscription(sub, attempt, ref, settings, seller) {
  const terms = sub?.auto_recurring;
  const isPayer = numberId(sub?.payer_id) === attempt.buyerId ||
    (sub?.status === 'pending' && sub.payer_id == null);
  return id(sub?.id) && sub.external_reference === ref && (!attempt.subscriptionId ||
    sub.id === attempt.subscriptionId) && numberId(sub.collector_id) === seller &&
    numberId(sub.application_id) === numberId(settings.applicationId) &&
    seller === attempt.sellerId && numberId(sub.application_id) === attempt.applicationId &&
    isPayer && states.has(sub.status) && terms?.currency_id === currency &&
    terms.frequency === recurring.frequency && terms.frequency_type === recurring.frequency_type &&
    cents(terms.transaction_amount) === attempt.amountCents && !terms.free_trial?.frequency;
}

function creationResult(plan, link = null) {
  return {environment: 'test', plan, currency, ...plans[plan], checkoutUrl: link};
}

function returnUrl(value) {
  try {
    const url = new URL(value);
    if (url.protocol === 'https:' && !url.username && !url.password) return url.href;
  } catch {
    // Leave checkout disabled until a valid test return URL is configured.
  }
  return '';
}

async function createSubscription({db, api, settings, now = Date.now}, request) {
  const empresaId = id(request.auth?.uid);
  if (!empresaId) throw new HttpsError('unauthenticated', 'Entre na conta de teste.');
  const plan = request.data?.plan;
  if (Object.keys(request.data ?? {}).length !== 1 || typeof plan !== 'string' ||
      !Object.hasOwn(plans, plan)) {
    throw new HttpsError('invalid-argument', 'Selecione um plano válido.');
  }
  const {tenant, company, access} = refs(db, empresaId);
  const assertTenant = (config, salon) => {
    if (!validTenant(config, salon, empresaId)) {
      throw new HttpsError('permission-denied', 'Empresa indisponível para testes de assinatura.');
    }
  };
  const [profile, salon] = await db.getAll(tenant, company);
  assertTenant(profile.data(), salon.data());
  if (plan === 'gratuito') {
    const active = effectivePlan((await access.get()).data(), now());
    return {...creationResult(plan), effectivePlan: active, effectiveLimits: {
      professionals: plans[active].professionals,
      monthlyBookings: plans[active].monthlyBookings,
    }};
  }
  const backUrl = returnUrl(settings.backUrl);
  let seller;
  try {
    seller = backUrl ? await verifiedSeller(api, settings) : '';
  } catch {
    seller = '';
  }
  if (!seller) throw new HttpsError('failed-precondition', 'Não foi possível confirmar o vendedor de teste.');

  const externalReference = `schema-test-${randomUUID()}`;
  const attempts = db.collection('mercadoPagoTestAttempts');
  const ref = attempts.doc(externalReference);
  const attempt = await db.runTransaction(async (tx) => {
    const [tenantRow, companyRow, accessRow] = await tx.getAll(tenant, company, access);
    const config = tenantRow.data();
    assertTenant(config, companyRow.data());
    const current = config.currentAttempt
      ? (await tx.get(attempts.doc(config.currentAttempt))).data() : null;
    if (current && current.status !== 'cancelled') {
      if (current.plan === plan && current.status === 'pending' && current.checkoutUrl &&
          current.buyerId === numberId(config.buyerId) && current.sellerId === seller &&
          current.applicationId === numberId(settings.applicationId)) {
        return {checkoutUrl: current.checkoutUrl};
      }
      throw new HttpsError('already-exists', 'Já existe uma tentativa ou assinatura de teste para esta empresa.');
    }
    if (effectivePlan(accessRow.data(), now()) !== 'gratuito') {
      throw new HttpsError('failed-precondition', 'A empresa ainda tem um período de teste pago.');
    }
    const record = {
      empresaId, plan, amountCents: plans[plan].amountCents, buyerId: numberId(config.buyerId),
      sellerId: seller, applicationId: numberId(settings.applicationId), status: 'creating',
      createdAt: stamp(now()),
    };
    tx.create(ref, record);
    tx.update(tenant, {currentAttempt: externalReference});
    return {...record, buyerEmail: config.buyerEmail};
  });
  if (attempt.checkoutUrl) return creationResult(plan, attempt.checkoutUrl);
  try {
    const created = await api('/preapproval', {
      status: 'pending', reason: `Schema Agenda Teste - ${plan}`, external_reference: externalReference,
      payer_email: attempt.buyerEmail, back_url: backUrl,
      auto_recurring: {...recurring, transaction_amount: attempt.amountCents / 100},
    }, externalReference);
    const link = checkoutUrl(created.init_point, created.id);
    if (!link || !validSubscription(created, attempt, externalReference, settings, seller)) throw new Error();
    const status = await db.runTransaction(async (tx) => {
      const previous = (await tx.get(ref)).data();
      if (previous.subscriptionId && previous.subscriptionId !== created.id) throw new Error();
      if (previous.status === 'creating') {
        tx.update(ref, {subscriptionId: created.id, checkoutUrl: link, status: created.status});
        return created.status;
      }
      if (previous.status === 'pending' && !previous.checkoutUrl) tx.update(ref, {checkoutUrl: link});
      return previous.status;
    });
    if (status !== 'pending') throw new Error();
    return creationResult(plan, link);
  } catch {
    // A timeout can hide a successful POST. Keep the reservation until a signed
    // webhook links it or an operator reconciles it with the seller's test account.
    throw new HttpsError('unavailable', 'Não foi possível confirmar o checkout. Confira a tentativa de teste antes de repetir.');
  }
}

function invoiceAndPayment(invoice, payment, subscription, attempt, now) {
  if (invoice?.currency_id == null || invoice.transaction_amount == null) {
    throw new Error('Incomplete invoice terms');
  }
  if (!numberId(invoice.id) || invoice.preapproval_id !== subscription.id ||
      (invoice.external_reference && invoice.external_reference !== subscription.external_reference) ||
      invoice.currency_id !== currency || cents(invoice.transaction_amount) !== attempt.amountCents) return null;
  const debit = time(invoice.debit_date);
  const modified = time(invoice.last_modified);
  if (!Number.isFinite(debit) || !Number.isFinite(modified)) throw new Error('Incomplete invoice dates');
  if (!payment) return {debit, modified, status: invoice.payment?.status ?? invoice.status};
  if (payment.currency_id == null || payment.transaction_amount == null ||
      payment.collector_id == null || payment.payer?.id == null || payment.status == null ||
      (payment.status === 'approved' && (payment.captured == null || !Number.isFinite(time(payment.date_approved))))) {
    throw new Error('Incomplete payment details');
  }
  const paymentId = numberId(payment.id);
  if (!paymentId || paymentId !== numberId(invoice.payment?.id) ||
      payment.currency_id !== currency || cents(payment.transaction_amount) !== attempt.amountCents ||
      numberId(payment.collector_id) !== attempt.sellerId || numberId(payment.payer?.id) !== attempt.buyerId) return null;
  const approvedAt = time(payment.date_approved);
  const refunded = cents(payment.transaction_amount_refunded ?? 0);
  return {
    debit, modified: Math.max(modified, time(payment.date_last_updated) || 0), paymentId, status: payment.status,
    approved: invoice.payment.status === 'approved' && payment.status === 'approved' &&
      payment.captured === true && refunded === 0 && Number.isFinite(approvedAt) &&
      debit >= attempt.createdAt.toMillis() - 300000 && debit <= now &&
      approvedAt >= attempt.createdAt.toMillis() - 300000 && approvedAt <= now + 300000,
  };
}

function subscriptionOrder(subscription, attempt) {
  const modified = time(subscription.last_modified);
  const version = subscription.version;
  const hasModified = Number.isFinite(modified);
  const hasVersion = Number.isSafeInteger(version) && version >= 0;
  const previousModified = attempt.providerModifiedAt?.toMillis();
  const previousVersion = attempt.providerVersion;
  let newer;
  if (hasModified && previousModified != null) {
    newer = modified > previousModified ||
      (modified === previousModified && hasVersion && previousVersion != null && version > previousVersion);
  } else if (hasVersion && previousVersion != null) {
    newer = version > previousVersion;
  } else if (hasModified || (hasVersion && previousModified == null)) {
    newer = true;
  } else {
    return null;
  }
  if (!newer || (attempt.status === 'cancelled' && subscription.status !== 'cancelled')) return {};
  return {
    ...(hasVersion && {providerVersion: version}),
    ...(hasModified && {providerModifiedAt: stamp(modified)}),
  };
}

async function applyEvent(db, settings, seller, subscription, invoice, payment, now) {
  const external = subscription?.external_reference;
  if (typeof external !== 'string' || !/^schema-test-[a-f0-9-]{36}$/.test(external)) return;
  const ref = db.collection('mercadoPagoTestAttempts').doc(external);
  const needsRetry = await db.runTransaction(async (tx) => {
    const attempt = (await tx.get(ref)).data();
    if (!attempt) return;
    const terms = subscription.auto_recurring;
    if (subscription.status == null || subscription.collector_id == null ||
        subscription.application_id == null || (subscription.status !== 'pending' && subscription.payer_id == null) ||
        terms?.frequency == null || terms.frequency_type == null ||
        terms.currency_id == null || terms.transaction_amount == null) {
      throw new Error('Incomplete subscription details');
    }
    if (!validSubscription(subscription, attempt, external, settings, seller)) return;
    const {tenant, company, access} = refs(db, attempt.empresaId);
    const [tenantRow, companyRow, accessRow] = await tx.getAll(tenant, company, access);
    const config = tenantRow.data();
    if (!validTenant(config, companyRow.data(), attempt.empresaId) ||
        numberId(config.buyerId) !== attempt.buyerId) return;
    const view = accessRow.data();
    const current = config.currentAttempt === external;
    const order = subscriptionOrder(subscription, attempt);
    const updateSubscription = order && Object.keys(order).length > 0;

    const charge = invoice ? invoiceAndPayment(invoice, payment, subscription, attempt, now) : null;
    if (invoice && !charge) return;
    const invoiceRef = charge ? ref.collection('invoices').doc(numberId(invoice.id)) : null;
    const oldInvoice = invoiceRef ? (await tx.get(invoiceRef)).data() : null;
    const paymentRef = charge?.approved
      ? db.collection('mercadoPagoTestPayments').doc(charge.paymentId) : null;
    const oldPayment = paymentRef ? await tx.get(paymentRef) : null;
    const grant = charge?.approved && !oldInvoice?.granted && !oldPayment?.exists;

    const viewChanges = {};
    if (current && (updateSubscription || charge) && view?.currentAttempt !== external) {
      Object.assign(viewChanges, {
        currentAttempt: external, requestedPlan: attempt.plan, subscriptionStatus: null,
        lastChargeAt: null, lastChargeStatus: null, lastChargeModified: null,
      });
    }
    if (updateSubscription) {
      const link = checkoutUrl(subscription.init_point, subscription.id);
      tx.update(ref, {
        subscriptionId: subscription.id, ...order, status: subscription.status,
        ...(subscription.status === 'pending' && link && {checkoutUrl: link}),
      });
      if (current) viewChanges.subscriptionStatus = subscription.status;
    }
    if (invoiceRef && (grant || !oldInvoice || charge.modified > oldInvoice.modified)) {
      tx.set(invoiceRef, {
        modified: Math.max(charge.modified, oldInvoice?.modified ?? 0), debitAt: stamp(charge.debit),
        status: charge.modified >= (oldInvoice?.modified ?? 0) ? charge.status ?? 'unknown' : oldInvoice.status,
        granted: Boolean(grant || oldInvoice?.granted),
      });
      if (current && (view?.currentAttempt !== external || !view.lastChargeAt ||
          charge.debit > view.lastChargeAt.toMillis() ||
          (charge.debit === view.lastChargeAt.toMillis() && charge.modified > (view.lastChargeModified ?? 0)))) {
        viewChanges.lastChargeAt = stamp(charge.debit);
        viewChanges.lastChargeModified = charge.modified;
        viewChanges.lastChargeStatus = charge.status ?? 'unknown';
      }
    }
    if (grant) {
      const end = paidThrough(charge.debit);
      tx.create(paymentRef, {attempt: external, invoice: invoiceRef.id, paidUntil: stamp(end)});
      if (end > (view?.paidUntil?.toMillis() ?? 0)) {
        viewChanges.paidPlan = attempt.plan;
        viewChanges.paidFrom = stamp(charge.debit);
        viewChanges.paidUntil = stamp(end);
      }
    }
    if (Object.keys(viewChanges).length) {
      tx.set(access, {...viewChanges, empresaId: attempt.empresaId, environment: 'test'}, {merge: true});
    }
    return order === null;
  });
  // A valid charge is applied independently. Retry only to reconcile missing
  // subscription metadata, with the invoice and payment IDs still deduplicated.
  if (needsRetry) throw new Error('Incomplete subscription ordering metadata');
}

async function handleEvent({db, api, settings, now = Date.now}, event) {
  const seller = await verifiedSeller(api, settings);
  if (!seller) throw new Error('Test seller unavailable');
  let invoice;
  let payment;
  let subscriptionId;
  if (event.topic === 'subscription_preapproval') {
    subscriptionId = id(event.resource);
  } else if (event.topic === 'subscription_authorized_payment') {
    if (!numberId(event.resource)) return;
    invoice = await api(`/authorized_payments/${event.resource}`);
    if (numberId(invoice?.id) !== event.resource) throw new Error('Incomplete invoice lookup');
    subscriptionId = id(invoice.preapproval_id);
    if (!subscriptionId) throw new Error('Invoice subscription unavailable');
    const paymentId = numberId(invoice.payment?.id);
    if (invoice.payment?.status === 'approved' && !paymentId) throw new Error('Invoice payment unavailable');
    if (paymentId) payment = await api(`/v1/payments/${paymentId}`);
  } else if (event.topic === 'payment') {
    if (!numberId(event.resource)) return;
    payment = await api(`/v1/payments/${event.resource}`);
    if (numberId(payment?.id) !== event.resource) throw new Error('Incomplete payment lookup');
    if (numberId(payment.collector_id) !== seller) return;
    const invoices = await api(`/authorized_payments/search?payment_id=${event.resource}`);
    const matches = (invoices.results ?? []).filter(row => numberId(row.payment?.id) === event.resource);
    const invoiceId = matches.length === 1 && numberId(matches[0].id);
    if (!invoiceId) {
      const external = payment.external_reference;
      if (typeof external === 'string' && /^schema-test-[a-f0-9-]{36}$/.test(external) &&
          (await db.collection('mercadoPagoTestAttempts').doc(external).get()).exists) {
        throw new Error('Subscription invoice not yet correlated');
      }
      return;
    }
    invoice = await api(`/authorized_payments/${invoiceId}`);
    if (numberId(invoice?.id) !== invoiceId) throw new Error('Incomplete invoice lookup');
    subscriptionId = id(invoice.preapproval_id);
    if (!subscriptionId) throw new Error('Invoice subscription unavailable');
  }
  if (!subscriptionId) return;
  const subscription = await api(`/preapproval/${subscriptionId}`);
  if (subscription?.id !== subscriptionId) throw new Error('Incomplete subscription lookup');
  await applyEvent(db, settings, seller, subscription, invoice, payment, now());
}

module.exports = {plans, effectivePlan, createSubscription, handleEvent};
