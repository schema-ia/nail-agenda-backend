const {randomUUID} = require('node:crypto');
const {Timestamp} = require('firebase-admin/firestore');
const {HttpsError} = require('firebase-functions/v2/https');
const {id, numberId, cents, verifiedSeller, checkoutUrl} = require('./provider');

const {plans, accessRef, activeCoverage, effectivePlan, bookingMonth, bookingCount} = require('../commercialPlans');
const {validRecurringAmount, invoicePlan, time} = require('./billingRates');
const {buildPlanChanges, detailsForChange} = require('./planChanges');
const currency = 'BRL';
const states = new Set(['pending', 'authorized', 'paused', 'cancelled']);
const recurring = {frequency: 1, frequency_type: 'months', currency_id: currency};
const stamp = (ms) => Timestamp.fromMillis(ms);

function refs(db, empresaId) {
  return {
    tenant: db.collection('mercadoPagoTestTenants').doc(empresaId),
    company: db.collection('empresa').doc(empresaId),
    access: accessRef(db, empresaId),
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
    validRecurringAmount(attempt, cents(terms.transaction_amount)) && !terms.free_trial?.frequency;
}

const planChanges = buildPlanChanges({refs, validTenant, validSubscription});

function creationResult(plan, link = null, attemptId = null, chargeRevision = 0) {
  const {amountCents, professionals, monthlyBookings} = plans[plan];
  return {environment: 'test', plan, currency, amountCents, professionals, monthlyBookings, checkoutUrl: link, ...(attemptId && {attemptId, chargeRevision})};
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
  const operation = request.data?.operation;
  if (operation === 'confirmCheckout' && Object.keys(request.data).length === 2 && id(request.data.attemptId)) {
    return confirmCheckout(db, empresaId, request.data.attemptId, now);
  }
  if (operation === 'previewPlanChange' && Object.keys(request.data).length === 2 &&
      ['pro', 'equipe'].includes(request.data.plan)) {
    return planChanges.run({db, api, settings, now}, empresaId, operation, request.data.plan);
  }
  if (operation === 'applyPlanChange' && Object.keys(request.data).length === 2 &&
      id(request.data.changeToken)) {
    return planChanges.run({db, api, settings, now}, empresaId, operation, request.data.changeToken);
  }
  if (operation === 'finance') return loadFinance(db, empresaId, request.data, now());
  if (Object.keys(request.data ?? {}).length === 1 && ['status', 'details', 'cancel'].includes(operation)) {
    return manageSubscription({db, api, settings, now}, empresaId, operation);
  }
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
    if (current?.planChange?.state === 'applying') {
      throw new HttpsError('failed-precondition', 'Confira a alteração da assinatura em andamento.');
    }
    if (current && current.status !== 'cancelled') {
      if (current.plan === plan && current.status === 'pending' && current.checkoutUrl &&
          current.buyerId === numberId(config.buyerId) && current.sellerId === seller &&
          current.applicationId === numberId(settings.applicationId)) {
        return {checkoutUrl: current.checkoutUrl, attemptId: config.currentAttempt,
          chargeRevision: accessRow.get('currentAttempt') === config.currentAttempt ? accessRow.get('lastChargeModified') : 0};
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
  if (attempt.checkoutUrl) return creationResult(plan, attempt.checkoutUrl, attempt.attemptId, attempt.chargeRevision);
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
    return creationResult(plan, link, externalReference);
  } catch {
    // A timeout can hide a successful POST. Keep the reservation until a signed
    // webhook links it or an operator reconciles it with the seller's test account.
    throw new HttpsError('unavailable', 'Não foi possível confirmar o checkout. Confira a tentativa de teste antes de repetir.');
  }
}

async function loadFinance(db, uid, data, now) {
  const {company, access} = refs(db, uid);
  const [salon, view] = await db.getAll(company, access);
  const plan = plans[effectivePlan(view.data(), now)];
  if (salon.get('proprietariaUid') !== uid || !plan.finance ||
      (data.professionalId && !plan.financeByProfessional)) {
    throw new HttpsError('permission-denied', 'O relatório não está disponível no plano atual.');
  }
  const {category, from, until, professionalId} = data;
  if (!['received', 'open', 'forecast'].includes(category) || !Number.isSafeInteger(from) ||
      !Number.isSafeInteger(until) || until <= from ||
      typeof professionalId !== 'string' || (professionalId && !id(professionalId))) {
    throw new HttpsError('invalid-argument', 'Confira o período do relatório.');
  }
  const received = category === 'received';
  const field = received ? 'paymentDate' : 'start';
  const start = category === 'forecast' ? Math.max(from, now) : from;
  if (start >= until) return {entries: []};
  let query = db.collection('appointment').where('empresaId', '==', uid);
  if (professionalId && !received) query = query.where('profissionalId', '==', professionalId);
  const rows = await query.where(field, '>=', stamp(start)).where(field, '<', stamp(until)).orderBy(field).get();
  const entries = rows.docs.flatMap((row) => {
    const item = row.data();
    if (professionalId && item.profissionalId !== professionalId) return [];
    const eligible = category === 'forecast' ? item.status === 'Marcado' :
      item.status === 'Concluído' && (received || item.paymentDate == null);
    if (!eligible) return [];
    return [{
      appointmentId: item.rowKey ?? row.id, customerName: item.customer ?? '',
      serviceName: item.serviceSnapshot ?? '', professionalId: item.profissionalId ?? '',
      professionalName: item.profissionalNome ?? '', date: item[field].toMillis(),
      total: typeof item.total === 'number' ? item.total : 0,
    }];
  });
  return {entries};
}

async function confirmCheckout(db, uid, attemptId, now) {
  const {tenant, company, access} = refs(db, uid);
  return db.runTransaction(async (tx) => {
    const [config, salon, view] = await tx.getAll(tenant, company, access);
    if (!validTenant(config.data(), salon.data(), uid)) {
      throw new HttpsError('permission-denied', 'Empresa indisponível para testes de assinatura.');
    }
    const data = view.data();
    const plan = effectivePlan(data, now());
    if (config.get('currentAttempt') !== attemptId || data?.currentAttempt !== attemptId ||
        data.paidAttempt !== attemptId || data.requestedPlan !== plan || plan === 'gratuito' ||
        data.checkoutConfirmed === attemptId) return {confirmed: false};
    tx.update(access, {checkoutConfirmed: attemptId});
    return {confirmed: true};
  });
}

async function manageSubscription({db, api, settings, now}, uid, operation) {
  const {tenant, company, access} = refs(db, uid);
  const [salon, view] = await db.getAll(company, access);
  if (salon.get('proprietariaUid') !== uid) {
    throw new HttpsError('permission-denied', 'Salão indisponível para esta conta.');
  }
  const currentTime = now();
  const paidPlan = effectivePlan(view.data(), currentTime);
  const paidUntil = activeCoverage(view.data(), currentTime)?.until ?? view.get('paidUntil')?.toMillis() ?? null;
  const bookingProfessionalId = salon.get('bookingProfessionalId') || uid;
  if (operation === 'status') return {effectivePlan: paidPlan, bookingProfessionalId,
    paidUntil};
  const test = (await tenant.get()).data();
  const testEnabled = Boolean(validTenant(test, salon.data(), uid));
  const activeAttempt = testEnabled && test.currentAttempt
    ? (await db.collection('mercadoPagoTestAttempts').doc(test.currentAttempt).get()).data() : null;
  if (operation === 'cancel') {
    if (activeAttempt?.planChange?.state === 'applying') {
      throw new HttpsError('failed-precondition', 'Confira a alteração de plano em andamento antes de cancelar.');
    }
    if (!testEnabled || activeAttempt?.empresaId !== uid || !id(activeAttempt.subscriptionId)) {
      throw new HttpsError('permission-denied', 'Assinatura de teste indisponível.');
    }
    const seller = await verifiedSeller(api, settings);
    const path = `/preapproval/${activeAttempt.subscriptionId}`;
    const subscription = seller && await api(path);
    if (!subscription || !validSubscription(subscription, activeAttempt, test.currentAttempt, settings, seller)) {
      throw new HttpsError('failed-precondition', 'Não foi possível confirmar a assinatura de teste.');
    }
    if (subscription.status !== 'cancelled') {
      const cancelled = await api(path, {status: 'cancelled'}, null, 'PUT');
      if (cancelled.status !== 'cancelled') throw new HttpsError('unavailable', 'Cancelamento ainda não confirmado.');
    }
    return {subscriptionStatus: 'cancelled'};
  }
  const month = bookingMonth(currentTime);
  const usage = paidPlan === 'gratuito' ? (await bookingCount(db, uid, month).get()).data().count : null;
  let nextChargeAt = view.get('nextChargeAt')?.toMillis() ?? null;
  if (nextChargeAt == null && activeAttempt?.empresaId === uid && activeAttempt.status === 'authorized' &&
      id(activeAttempt.subscriptionId)) {
    try {
      const seller = await verifiedSeller(api, settings);
      if (seller) {
        const subscription = await api(`/preapproval/${activeAttempt.subscriptionId}`);
        if (validSubscription(subscription, activeAttempt, test.currentAttempt, settings, seller)) {
          const next = time(subscription.next_payment_date);
          if (subscription.status === 'authorized' && Number.isFinite(next)) nextChargeAt = next;
        }
      }
    } catch {
      // The confirmed Firestore entitlement remains available if a forecast lookup fails.
    }
  }
  const attemptId = activeAttempt?.empresaId === uid ? test.currentAttempt : null;
  const lastChargeStatus = attemptId && view.get('currentAttempt') === attemptId ? view.get('lastChargeStatus') : null;
  return {...detailsForChange(activeAttempt, view.data(), currentTime),
    effectivePlan: paidPlan, bookingProfessionalId, catalog: plans, usage, month: month.key, nextChargeAt,
    attemptId, lastChargeStatus: lastChargeStatus ?? null,
    chargeRevision: attemptId && view.get('currentAttempt') === attemptId ? view.get('lastChargeModified') ?? 0 : 0,
    paidUntil, testEnabled,
    subscriptionStatus: activeAttempt?.status ?? view.get('subscriptionStatus') ?? 'none',
    canCancel: Boolean(activeAttempt?.planChange?.state !== 'applying' && activeAttempt?.subscriptionId && ['authorized', 'paused', 'pending'].includes(activeAttempt.status))};
}

function invoiceAndPayment(invoice, payment, subscription, attempt, stored, now) {
  if (invoice?.currency_id == null || invoice.transaction_amount == null) {
    throw new Error('Incomplete invoice terms');
  }
  if (!numberId(invoice.id) || invoice.preapproval_id !== subscription.id ||
      (invoice.external_reference && invoice.external_reference !== subscription.external_reference) ||
      invoice.currency_id !== currency) return null;
  const plan = invoicePlan(attempt, invoice, stored);
  if (!plan) return null;
  const amountCents = cents(invoice.transaction_amount);
  const debit = time(invoice.debit_date);
  const modified = time(invoice.last_modified);
  if (!Number.isFinite(debit) || !Number.isFinite(modified)) throw new Error('Incomplete invoice dates');
  if (!payment) return {debit, modified, plan, amountCents, status: invoice.payment?.status ?? invoice.status};
  if (payment.currency_id == null || payment.transaction_amount == null ||
      payment.collector_id == null || payment.payer?.id == null || payment.status == null ||
      (payment.status === 'approved' && (payment.captured == null || !Number.isFinite(time(payment.date_approved))))) {
    throw new Error('Incomplete payment details');
  }
  const paymentId = numberId(payment.id);
  if (!paymentId || paymentId !== numberId(invoice.payment?.id) ||
      payment.currency_id !== currency || cents(payment.transaction_amount) !== amountCents ||
      numberId(payment.collector_id) !== attempt.sellerId || numberId(payment.payer?.id) !== attempt.buyerId) return null;
  const approvedAt = time(payment.date_approved);
  const refunded = cents(payment.transaction_amount_refunded ?? 0);
  return {
    debit, plan, amountCents, modified: Math.max(modified, time(payment.date_last_updated) || 0), paymentId, status: payment.status,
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

    const invoiceId = invoice && numberId(invoice.id);
    if (invoice && !invoiceId) return;
    const invoiceRef = invoiceId ? ref.collection('invoices').doc(invoiceId) : null;
    const oldInvoice = invoiceRef ? (await tx.get(invoiceRef)).data() : null;
    if (invoice && attempt.planChange?.state === 'applying' &&
        cents(invoice.transaction_amount) === attempt.planChange.toCents) {
      throw new Error('Invoice awaiting plan change reconciliation');
    }
    const charge = invoice ? invoiceAndPayment(invoice, payment, subscription, attempt, oldInvoice, now) : null;
    if (invoice && !charge) return;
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
      const change = attempt.planChange;
      const cancelledBeforeChange = change?.state === 'applying' && subscription.status === 'cancelled' &&
        cents(subscription.auto_recurring.transaction_amount) === change.fromCents;
      tx.update(ref, {
        subscriptionId: subscription.id, ...order, status: subscription.status,
        ...(cancelledBeforeChange && {planChange: {...change, state: 'declined'}}),
        ...(subscription.status === 'pending' && link && {checkoutUrl: link}),
      });
      if (current) {
        const next = time(subscription.next_payment_date);
        viewChanges.subscriptionStatus = subscription.status;
        viewChanges.nextChargeAt = subscription.status === 'authorized' && Number.isFinite(next) ? stamp(next) : null;
      }
    }
    if (invoiceRef && (grant || !oldInvoice || charge.modified > oldInvoice.modified)) {
      tx.set(invoiceRef, {
        modified: Math.max(charge.modified, oldInvoice?.modified ?? 0), debitAt: stamp(charge.debit),
        status: charge.modified >= (oldInvoice?.modified ?? 0) ? charge.status ?? 'unknown' : oldInvoice.status,
        granted: Boolean(grant || oldInvoice?.granted), amountCents: charge.amountCents, plan: charge.plan,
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
      tx.create(paymentRef, {attempt: external, invoice: invoiceRef.id, paidUntil: stamp(end),
        amountCents: charge.amountCents, plan: charge.plan});
      const change = attempt.planChange;
      const pastEnd = Math.max(view?.paidUntil?.toMillis() ?? 0, view?.nextPaidUntil?.toMillis() ?? 0);
      if (current && change?.state === 'awaiting' && charge.plan === change.to &&
          end > change.paidUntil && end > pastEnd) {
        tx.update(ref, {planChange: {...change, state: 'settled', settledAt: now}});
      }
      if (current && end > pastEnd) {
        if (charge.plan === 'equipe' && config.courtesyUsed === true) {
          tx.update(tenant, {courtesyUsed: false});
        }
        const coverage = activeCoverage(view, now);
        viewChanges.paidAttempt = external;
        if (charge.plan === 'pro' && coverage?.plan === 'equipe' && coverage.until > now) {
          // A captured, early renewal must not cut short the already-paid Team period.
          viewChanges.nextPaidPlan = charge.plan;
          viewChanges.nextPaidFrom = stamp(coverage.until);
          viewChanges.nextPaidUntil = stamp(end);
        } else {
          Object.assign(viewChanges, {paidPlan: charge.plan, paidFrom: stamp(charge.debit), paidUntil: stamp(end),
            nextPaidPlan: null, nextPaidFrom: null, nextPaidUntil: null});
        }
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
  const external = subscription.external_reference;
  if (typeof external === 'string' && /^schema-test-[a-f0-9-]{36}$/.test(external)) {
    const attempt = (await db.collection('mercadoPagoTestAttempts').doc(external).get()).data();
    const change = attempt?.planChange;
    if (change?.state === 'applying' &&
        cents(subscription.auto_recurring?.transaction_amount) === change.toCents &&
        validSubscription(subscription, attempt, external, settings, seller)) {
      await planChanges.confirmed(db, settings, seller, attempt.empresaId, external, subscription, now);
    }
  }
  await applyEvent(db, settings, seller, subscription, invoice, payment, now());
}

module.exports = {plans, effectivePlan, createSubscription, handleEvent};
