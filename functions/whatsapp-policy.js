const {createHash, createHmac, timingSafeEqual} = require('node:crypto');

const DAY = 86400000;
const WINDOW = 29 * DAY;
const REGION = 'southamerica-east1';
const OUTBOX = 'whatsappOutbox';

function normalizePhone(value) {
  if (typeof value !== 'string' || !/^\+?[\d().\s-]+$/.test(value)) return '';
  const digits = value.replace(/\D/g, '');
  const national = digits.length > 11 && digits.startsWith('55') ? digits.slice(2) : digits;
  return /^[1-9][1-9](?:9\d{8}|[2-5]\d{7})$/.test(national) ? '55' + national : '';
}

function eligibility(config, empresaId, customer, expectedPhone, customerId) {
  if (config?.active !== true || config.empresaId !== empresaId) return 'disabled';
  const phone = normalizePhone(customer.whatsapp);
  if (!phone) return 'invalidPhone';
  if (phone !== normalizePhone(config.recipient) || (expectedPhone && phone !== expectedPhone)
      || (config.customerId && config.customerId !== customerId)) return 'outsidePilot';
  if (customer.whatsappConsent !== true || !customer.whatsappConsentAt?.toMillis
      || customer.whatsappConsentAt.toMillis() > Date.now()
      || !['customerForm', 'appointmentForm'].includes(customer.whatsappConsentSource)
      || normalizePhone(customer.whatsappConsentPhone) !== phone) return 'noConsent';
  return 'pending';
}

function notificationId(empresaId, appointmentId, version, kind) {
  return createHash('sha256').update(JSON.stringify([empresaId, appointmentId, version, kind])).digest('hex');
}

function reminderTime(start, now, pilotMinutes) {
  const lead = Number.isInteger(pilotMinutes) && pilotMinutes >= 1 && pilotMinutes <= 60
    ? pilotMinutes * 60000 : DAY;
  return start - now > lead ? start - lead : null;
}

function isCurrent(appointment, job, now = Date.now()) {
  return appointment?.empresaId === job.empresaId && appointment.status === 'Marcado'
    && appointment.whatsappVersion === job.version && appointment.start?.toMillis() > now;
}

function validSignature(raw, signature, secret) {
  if (!secret || !Buffer.isBuffer(raw) || !/^sha256=[a-f0-9]{64}$/.test(signature || '')) return false;
  const expected = createHmac('sha256', secret).update(raw).digest();
  return timingSafeEqual(expected, Buffer.from(signature.slice(7), 'hex'));
}

const clean = (value) => String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, 200);

function templatePayload(id, job, appointment, customer, salon) {
  const hasButtons = appointment.whatsappConfirmation === 'awaiting';
  const name = job.kind === 'initial' ? 'nail_agenda_confirmacao'
    : hasButtons ? 'nail_agenda_lembrete' : 'nail_agenda_lembrete_informativo';
  const date = appointment.start.toDate();
  const timeZone = salon.timeZone || 'America/Sao_Paulo';
  const values = [
    clean(customer.name).split(' ')[0], salon.nome, job.service, job.professional,
    new Intl.DateTimeFormat('pt-BR', {timeZone, dateStyle: 'short'}).format(date),
    new Intl.DateTimeFormat('pt-BR', {timeZone, timeStyle: 'short'}).format(date),
  ];
  if (values.some((value) => !clean(value))) throw new Error('Dados incompletos no modelo.');
  const components = [{type: 'body', parameters: values.map((value) => ({type: 'text', text: clean(value)}))}];
  if (job.kind === 'initial' || hasButtons) {
    ['confirm', 'reschedule'].forEach((action, index) => components.push({
      type: 'button', sub_type: 'quick_reply', index: String(index),
      parameters: [{type: 'payload', payload: id + ':' + action}],
    }));
  }
  return {
    messaging_product: 'whatsapp', to: job.phone, type: 'template',
    biz_opaque_callback_data: id,
    template: {name, language: {code: 'pt_BR'}, components},
  };
}

module.exports = {DAY, WINDOW, REGION, OUTBOX, normalizePhone, eligibility, notificationId,
  reminderTime, isCurrent, validSignature, templatePayload};
