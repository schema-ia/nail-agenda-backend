const {Timestamp} = require('firebase-admin/firestore');

const plans = Object.freeze({
  gratuito: {amountCents: 0, professionals: 1, monthlyBookings: 30, finance: false, smartReturns: false, team: false, financeByProfessional: false},
  pro: {amountCents: 1990, professionals: 1, monthlyBookings: null, finance: true, smartReturns: true, team: false, financeByProfessional: false},
  equipe: {amountCents: 3990, professionals: null, monthlyBookings: null, finance: true, smartReturns: true, team: true, financeByProfessional: true},
});

function accessRef(db, empresaId) {
  return db.collection('mercadoPagoTestAccess').doc(empresaId);
}

function effectivePlan(access, now) {
  return access?.environment === 'test' && access.paidUntil?.toMillis() > now &&
    access.paidFrom?.toMillis() <= now && Object.hasOwn(plans, access.paidPlan)
    ? access.paidPlan : 'gratuito';
}

const saoPaulo = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'America/Sao_Paulo', year: 'numeric', month: '2-digit', day: '2-digit',
});

function parts(ms) {
  return Object.fromEntries(saoPaulo.formatToParts(ms).map(({type, value}) => [type, Number(value)]));
}

function localMidnight(year, month) {
  const noon = Date.UTC(year, month - 1, 1, 12);
  // The start of a civil month is the first instant labeled day 1 in São Paulo.
  let lo = noon - 86400000;
  let hi = noon;
  const dayOne = parts(noon);
  while (hi - lo > 1) {
    const mid = Math.floor((hi + lo) / 2);
    const day = parts(mid);
    if (day.year === dayOne.year && day.month === dayOne.month && day.day === 1) hi = mid;
    else lo = mid;
  }
  return Timestamp.fromMillis(hi);
}

function bookingMonth(ms) {
  const {year, month} = parts(ms);
  return {key: `${year}-${String(month).padStart(2, '0')}`, start: localMidnight(year, month), end: localMidnight(year, month + 1)};
}

function bookingCount(db, empresaId, month, limit) {
  const query = db.collection('appointment').where('empresaId', '==', empresaId)
    .where('status', 'in', ['Marcado', 'Concluído', 'Falta'])
    .where('start', '>=', month.start).where('start', '<', month.end);
  return (limit == null ? query : query.limit(limit)).count();
}

module.exports = {plans, accessRef, effectivePlan, bookingMonth, bookingCount};
