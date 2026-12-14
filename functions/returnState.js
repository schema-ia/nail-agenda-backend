const clock = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'America/Sao_Paulo', year: 'numeric', month: '2-digit', day: '2-digit',
});
const dayMs = 86400000;
const interval = (service) => service?.active !== false && validInterval(service?.returnIntervalDays)
  ? service.returnIntervalDays : 0;
const validInterval = (value) => Number.isInteger(value) && value > 0 && value <= 36500;

function salonDay(ms) {
  const parts = Object.fromEntries(clock.formatToParts(ms).map(({type, value}) => [type, value]));
  return Date.UTC(+parts.year, +parts.month - 1, +parts.day) / dayMs;
}

function projectReturn(pair, service, last, future, previous, now) {
  const days = interval(service);
  if (!last || !days) return null;
  const lastDay = salonDay(last.start);
  const dueDay = lastDay + days;
  const today = salonDay(now);
  const sameCycle = previous?.lastAppointmentId === last.id;
  const contactedAt = sameCycle ? previous.contactedAt ?? null : null;
  const contactUntil = contactedAt == null ? null : contactedAt + 7 * dayMs;
  const snoozeDay = sameCycle ? previous.snoozeDay ?? null : null;
  let state = 'pending';
  let displayDay = dueDay;
  let nextProcessAt = null;
  if (future != null) {
    state = 'booked';
    nextProcessAt = future;
  } else if (snoozeDay > today) {
    state = 'snoozed';
    // The daily run is at 05:00 local. This timestamp marks eligibility.
    nextProcessAt = snoozeDay * dayMs + 3 * 3600000;
  } else if (contactUntil > now) {
    state = 'contacted';
    displayDay = salonDay(contactedAt);
    nextProcessAt = contactUntil;
  }
  return {
    ...pair, serviceName: service.name || '', lastAppointmentId: last.id,
    professionalId: last.profissionalId || '', professionalName: last.profissionalNome || '',
    customerName: last.customer || '', lastDay, dueDay, contactedAt, snoozeDay, state, displayDay,
    listed: state === 'pending' || state === 'contacted', nextProcessAt,
  };
}

module.exports = {interval, validInterval, salonDay, projectReturn};
