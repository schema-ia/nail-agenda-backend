const {randomUUID} = require('node:crypto');
const {Timestamp} = require('firebase-admin/firestore');
const {HttpsError} = require('firebase-functions/v2/https');
const {plans, activeCoverage, effectivePlan} = require('../commercialPlans');
const {cents, numberId, verifiedSeller, ProviderError} = require('./provider');
const {paidTiers, billingPlan, nextCharge, time} = require('./billingRates');

const formatDate = new Intl.DateTimeFormat('pt-BR', {timeZone: 'America/Sao_Paulo', dateStyle: 'short'});
const formatMoney = new Intl.NumberFormat('pt-BR', {style: 'currency', currency: 'BRL'});
const money = (amount) => formatMoney.format(amount / 100);
const stamp = Timestamp.fromMillis;
const stale = () => new HttpsError('failed-precondition', 'A previsão mudou. Consulte novamente antes de confirmar.');
const locked = () => new HttpsError('failed-precondition', 'Aguarde a confirmação da renovação com o novo valor antes de mudar novamente.');
const sameForecast = (a, b) => Object.keys(b).every(key => a?.[key] === b[key]);
const tokenFor = (change) => change?.token ?? change?.id;
const unavailable = () => new HttpsError('unavailable', 'Ainda não foi possível confirmar a alteração. Use Conferir alteração para continuar.');

function eligible(attempt, view, now) {
  const plan = billingPlan(attempt);
  return attempt?.status === 'authorized' && attempt.subscriptionId && paidTiers.has(plan) &&
    effectivePlan(view, now) === plan && view.currentAttempt;
}

function forecastText(quote) {
  const {next} = quote;
  const amount = money(quote.toCents);
  const date = next.at == null ? '' : formatDate.format(next.at);
  let text;
  if (next.invoice) {
    text = next.uncertain || next.multiple
      ? `Já existe cobrança de ${money(next.amount)} em aberto. A data da próxima tentativa e a ordem dos débitos dependem do Mercado Pago.`
      : `A próxima cobrança já foi gerada por ${money(next.amount)}, com débito previsto em ${date}. Ela mantém esse valor.`;
    text += ` As novas cobranças serão de ${amount} por mês.`;
  } else {
    text = date
      ? `A próxima cobrança está prevista para ${date}, por ${amount}. Se o Mercado Pago gerar a cobrança antes da alteração, ela poderá manter o valor anterior.`
      : `As novas cobranças serão de ${amount} por mês. O Mercado Pago ainda não confirmou a data do próximo débito.`;
  }
  return text;
}

function quoteResult(quote, recovering = false) {
  return {changeToken: tokenFor(quote), changeTarget: quote.to, changeState: recovering ? 'applying' : 'quoted',
    changeSummary: forecastText(quote) + (quote.to === 'equipe'
      ? quote.courtesy
        ? ` A mudança não gera cobrança adicional. O Equipe é liberado como cortesia até ${formatDate.format(quote.paidUntil)}.`
        : ' A mudança não gera cobrança adicional. A cortesia já foi usada. O Equipe será liberado após um pagamento no novo valor.'
      : ` O Equipe continua disponível no período pago, até ${formatDate.format(quote.paidUntil)}. O Pro começa com a confirmação de uma renovação pelo novo valor.`)};
}

function detailsForChange(attempt, access, now) {
  const state = attempt?.planChange?.state;
  const scheduled = access?.nextPaidFrom?.toMillis() > now && access?.nextPaidPlan === 'pro';
  const from = billingPlan(attempt);
  const current = eligible(attempt, access, now);
  return {billingPlan: paidTiers.has(from) ? from : null,
    changeState: scheduled ? 'scheduled' : ['applying', 'awaiting'].includes(state) ? state : null,
    changeTarget: scheduled ? 'pro' : ['applying', 'awaiting'].includes(state) ? attempt.planChange.to :
      current ? (from === 'pro' ? 'equipe' : 'pro') : null,
    canChangePlan: Boolean(state === 'applying' || (current && state !== 'awaiting'))};
}

function resultForConfirmed(change) {
  const pricing = change.nextConfirmed ? forecastText({...change, next: change.nextConfirmed}) :
    `Mensalidade das novas cobranças alterada para ${money(change.toCents)}. Confirme o próximo débito com o Mercado Pago.`;
  const access = change.to === 'equipe'
    ? change.courtesyGranted ? ' O Equipe foi liberado como cortesia no período atual.' :
      ' O Equipe será liberado após a confirmação de um pagamento com o novo valor.'
    : ' O Equipe permanece disponível no período já pago. O Pro depende da confirmação de uma renovação com o novo valor.';
  return {changeState: change.state, changeTarget: change.to, changeSummary: pricing + access};
}

function buildPlanChanges({refs, validTenant, validSubscription}) {
  async function read(tx, db, uid, expected) {
    const links = refs(db, uid);
    const load = (...docs) => tx ? tx.getAll(...docs) : db.getAll(...docs);
    const [tenant, company, access] = await load(links.tenant, links.company, links.access);
    const config = tenant.data();
    if (!validTenant(config, company.data(), uid) || !config.currentAttempt ||
        (expected && config.currentAttempt !== expected)) {
      throw new HttpsError('permission-denied', 'Assinatura de teste indisponível para esta conta.');
    }
    const ref = db.collection('mercadoPagoTestAttempts').doc(config.currentAttempt);
    const [doc] = await load(ref);
    const attempt = doc.data();
    if (attempt?.empresaId !== uid || numberId(config.buyerId) !== attempt.buyerId || !attempt.subscriptionId) {
      throw new HttpsError('permission-denied', 'Assinatura de teste indisponível para esta conta.');
    }
    return {ref, access: links.access, tenant: links.tenant, config, attempt, view: access.data(), external: doc.id};
  }

  async function inspect(api, settings, ctx, now) {
    const seller = await verifiedSeller(api, settings);
    const path = '/preapproval/' + ctx.attempt.subscriptionId;
    const sub = seller && await api(path);
    const end = time(sub?.auto_recurring?.end_date);
    if (!sub || sub.status !== 'authorized' || sub.preapproval_plan_id ||
        (Number.isFinite(end) && end <= now()) || !validSubscription(sub, ctx.attempt, ctx.external, settings, seller)) {
      throw new HttpsError('failed-precondition', 'A assinatura mensal de teste precisa estar ativa para a alteração.');
    }
    return {path, sub, seller};
  }

  async function confirmed(db, settings, seller, uid, external, subscription, now, snapshot) {
    return db.runTransaction(async tx => {
      const ctx = await read(tx, db, uid, external);
      const {attempt, view} = ctx;
      const change = attempt.planChange;
      if (change?.state !== 'applying') return change;
      const applied = cents(subscription?.auto_recurring?.transaction_amount) === change.toCents &&
        validSubscription(subscription, attempt, external, settings, seller);
      if (!applied) return change;
      const when = time(subscription.last_modified);
      const observed = now();
      const withinRequest = when >= change.startedAt && when <= observed;
      const finish = time(subscription.next_payment_date);
      const next = Number.isFinite(finish) ? finish : null;
      const terms = {from: change.from, to: change.to, fromCents: change.fromCents, toCents: change.toCents,
        fromAt: withinRequest ? when : change.startedAt, toAt: withinRequest ? when : observed};
      const sameAttempt = view?.currentAttempt === external;
      const coverage = activeCoverage(view, observed);
      const currentCycle = sameAttempt && coverage?.plan === 'pro' && coverage.until === change.paidUntil;
      const courtesyGranted = Boolean(change.courtesy && !ctx.config.courtesyUsed && currentCycle);
      const done = {...change, state: 'awaiting', confirmedAt: observed, nextConfirmed: snapshot ?? null, courtesyGranted};
      tx.update(ctx.ref, {planChange: done, rateChanges: [...(attempt.rateChanges ?? []), terms]});
      if (sameAttempt) {
        tx.update(ctx.access, {nextChargeAt: next == null ? null : stamp(next),
          ...(courtesyGranted && {courtesyUntil: stamp(change.paidUntil)})});
      }
      if (courtesyGranted) tx.update(ctx.tenant, {courtesyUsed: true});
      return done;
    });
  }

  async function run({db, api, settings, now}, uid, operation, input) {
    const ctx = await read(null, db, uid);
    const {attempt, view} = ctx;
    const current = attempt.planChange;
    const recovering = current?.state === 'applying';
    if (operation === 'previewPlanChange' && recovering) {
      const {sub, seller} = await inspect(api, settings, ctx, now);
      if (cents(sub.auto_recurring.transaction_amount) === current.toCents) {
        return resultForConfirmed(await confirmed(db, settings, seller, uid, ctx.external, sub, now));
      }
      if (current.leaseUntil > now()) throw unavailable();
      const next = await nextCharge(api, sub, now());
      const quote = {...current, next, token: randomUUID(), expires: now() + 300000};
      await db.runTransaction(async tx => {
        const fresh = await read(tx, db, uid, ctx.external);
        const change = fresh.attempt.planChange;
        if (change?.id !== current.id || tokenFor(change) !== tokenFor(current) ||
            change.state !== 'applying' || change.leaseUntil > now()) throw unavailable();
        tx.update(fresh.ref, {planChange: quote});
      });
      return quoteResult(quote, true);
    }
    if (operation === 'applyPlanChange' && tokenFor(current) === input &&
        ['awaiting', 'settled'].includes(current.state)) return resultForConfirmed(current);
    if (!recovering && (current?.state === 'awaiting' || !eligible(attempt, view, now()) ||
        view.currentAttempt !== ctx.external)) throw locked();

    if (operation === 'previewPlanChange') {
      if (input === billingPlan(attempt) || !paidTiers.has(input)) throw stale();
      const {sub} = await inspect(api, settings, ctx, now);
      const next = await nextCharge(api, sub, now());
      if (!next.invoice && next.at == null) {
        throw new HttpsError('failed-precondition', 'O Mercado Pago ainda não informou a próxima renovação. Consulte novamente em outro momento.');
      }
      const quote = {id: randomUUID(), state: 'quoted', from: billingPlan(attempt), to: input,
        courtesy: input === 'equipe' && !ctx.config.courtesyUsed,
        fromCents: cents(sub.auto_recurring.transaction_amount), toCents: plans[input].amountCents,
        next, paidUntil: activeCoverage(view, now()).until, expires: now() + 300000};
      await db.runTransaction(async tx => {
        const fresh = await read(tx, db, uid, ctx.external);
        if (!eligible(fresh.attempt, fresh.view, now()) || billingPlan(fresh.attempt) !== quote.from ||
            activeCoverage(fresh.view, now())?.until !== quote.paidUntil ||
            (quote.courtesy !== (input === 'equipe' && !fresh.config.courtesyUsed)) ||
            ['applying', 'awaiting'].includes(fresh.attempt.planChange?.state)) throw locked();
        tx.update(fresh.ref, {planChange: quote});
      });
      return quoteResult(quote);
    }

    if (!current || tokenFor(current) !== input || (!recovering && (current.state !== 'quoted' || current.expires <= now()))) throw stale();
    const checked = await inspect(api, settings, ctx, now);
    if (recovering && cents(checked.sub.auto_recurring.transaction_amount) === current.toCents) {
      return resultForConfirmed(await confirmed(db, settings, checked.seller, uid, ctx.external, checked.sub, now));
    }
    if (recovering && current.leaseUntil > now()) throw unavailable();
    const next = await nextCharge(api, checked.sub, now());
    if (current.expires <= now() || !sameForecast(current.next, next)) throw stale();
    await db.runTransaction(async tx => {
      const fresh = await read(tx, db, uid, ctx.external);
      const change = fresh.attempt.planChange;
      if (!change || tokenFor(change) !== input || !['quoted', 'applying'].includes(change.state) ||
          change.expires <= now()) throw stale();
      if (change.state === 'quoted' && (!eligible(fresh.attempt, fresh.view, now()) ||
          fresh.view.currentAttempt !== fresh.external || activeCoverage(fresh.view, now())?.until !== change.paidUntil ||
          (change.courtesy !== (change.to === 'equipe' && !fresh.config.courtesyUsed)))) throw stale();
      if (change.state === 'applying' && change.leaseUntil > now()) throw unavailable();
      tx.update(fresh.ref, {planChange: {...change, state: 'applying',
        startedAt: change.startedAt ?? now(), leaseUntil: now() + 75000}});
    });

    let sub;
    try {
      await api(checked.path, {auto_recurring: {transaction_amount: current.toCents / 100}}, current.id, 'PUT');
      sub = await api(checked.path);
    } catch (error) {
      if (error instanceof ProviderError && error.status === 400) {
        const unchanged = await api(checked.path).catch(() => null);
        if (unchanged && cents(unchanged.auto_recurring?.transaction_amount) === current.fromCents &&
            validSubscription(unchanged, attempt, ctx.external, settings, checked.seller)) {
          await db.runTransaction(async tx => {
            const fresh = await read(tx, db, uid, ctx.external);
            if (tokenFor(fresh.attempt.planChange) === input && fresh.attempt.planChange.state === 'applying') {
              tx.update(fresh.ref, {planChange: {...fresh.attempt.planChange, state: 'declined'}});
            }
          });
          throw new HttpsError('failed-precondition', 'O Mercado Pago recusou a alteração da mensalidade desta assinatura.');
        }
      }
      throw unavailable();
    }
    if (!validSubscription(sub, {...attempt, planChange: {...current, state: 'applying'}}, ctx.external, settings, checked.seller) ||
        cents(sub.auto_recurring.transaction_amount) !== current.toCents) throw unavailable();
    const revised = await nextCharge(api, sub, now()).catch(() => null);
    const done = await confirmed(db, settings, checked.seller, uid, ctx.external, sub, now, revised);
    if (!done || done.state === 'applying') throw unavailable();
    return resultForConfirmed(done);
  }

  return {run, confirmed};
}

module.exports = {buildPlanChanges, detailsForChange};
