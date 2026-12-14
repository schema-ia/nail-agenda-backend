const {cents, numberId} = require('./provider');

const time = (value) => typeof value === 'string' ? Date.parse(value) : NaN;
const unresolvedPayments = new Set(['pending', 'authorized', 'in_process', 'in_mediation']);
const paidTiers = new Set(['pro', 'equipe']);
const billingPlan = (attempt) => attempt?.rateChanges?.at(-1)?.to ?? attempt?.plan;

function validRecurringAmount(attempt, amount) {
  if (amount === (attempt.rateChanges?.at(-1)?.toCents ?? attempt.amountCents)) return true;
  const change = attempt.planChange;
  return change?.state === 'applying' && amount === change.toCents;
}

function invoicePlan(attempt, invoice, stored) {
  const amount = cents(invoice.transaction_amount);
  const changes = attempt.rateChanges ?? [];
  if (!changes.length) return amount === attempt.amountCents ? attempt.plan : null;
  // The amount of an issued invoice is immutable, including its payment retries.
  if (stored?.amountCents != null) return stored.amountCents === amount ? stored.plan : null;
  const created = time(invoice.date_created);
  if (!Number.isFinite(created)) {
    if (stored && time(invoice.debit_date) < changes[0].fromAt && amount === attempt.amountCents) return attempt.plan;
    throw new Error('Missing invoice creation time for a changed subscription');
  }
  let plan = attempt.plan;
  let expected = attempt.amountCents;
  for (const change of changes) {
    if (created < change.fromAt) break;
    if (created <= change.toAt && amount === change.fromCents) return change.from;
    if (created <= change.toAt && amount === change.toCents) return change.to;
    plan = change.to;
    expected = change.toCents;
    if (created <= change.toAt) break;
  }
  return expected === amount ? plan : null;
}

async function nextCharge(api, subscription, now) {
  const date = time(subscription.next_payment_date);
  const recurringAmount = cents(subscription.auto_recurring.transaction_amount);
  const pending = [];
  const ids = new Set();
  const limit = 15;
  for (let offset = 0; offset < 75; offset += limit) {
    const query = new URLSearchParams({preapproval_id: subscription.id, offset, limit});
    const page = await api('/authorized_payments/search?' + query);
    if (!Array.isArray(page.results) || !Number.isSafeInteger(page.paging?.total) ||
        page.paging.offset !== offset || page.results.length !== Math.min(limit, Math.max(0, page.paging.total - offset))) {
      throw new Error('Incomplete invoice search');
    }
    for (const item of page.results) {
      const invoice = numberId(item.id);
      if (!invoice || ids.has(invoice) || item.preapproval_id !== subscription.id ||
          (item.external_reference && item.external_reference !== subscription.external_reference)) throw new Error('Inconsistent invoice search');
      ids.add(invoice);
      if (!['scheduled', 'processed', 'recycling', 'cancelled'].includes(item.status)) throw new Error('Unknown invoice status');
      const paymentStatus = item.payment?.status;
      if (item.status === 'cancelled' || paymentStatus === 'approved' ||
          (!['scheduled', 'recycling'].includes(item.status) && !unresolvedPayments.has(paymentStatus))) continue;
      const debit = time(item.debit_date);
      const amount = cents(item.transaction_amount);
      if (!Number.isFinite(debit) || !amount || item.currency_id !== 'BRL') throw new Error('Incomplete upcoming invoice');
      pending.push({invoice, at: debit, amount, retry: item.status === 'recycling' || unresolvedPayments.has(paymentStatus)});
    }
    if (offset + page.results.length >= page.paging.total) {
      pending.sort((a, b) => a.at - b.at || a.invoice.localeCompare(b.invoice));
      const first = pending[0];
      return {
        amount: first?.amount ?? recurringAmount, at: first?.at ?? (date > now ? date : null),
        invoice: first?.invoice ?? null, estimated: !first, uncertain: Boolean(first && (first.retry || first.at <= now)),
        providerAt: date > now ? date : null, multiple: pending.length > 1,
      };
    }
  }
  throw new Error('Too many invoices to verify the next charge');
}

module.exports = {paidTiers, billingPlan, validRecurringAmount, invoicePlan, nextCharge, time};
