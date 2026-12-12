const {onSchedule} = require('firebase-functions/v2/scheduler');
const {REGION} = require('./whatsapp-policy');
const {recover} = require('./whatsapp-outbox');

exports.reserveAppointment = require('./reserveAppointment').reserveAppointment;
exports.recoverWhatsAppNotifications = onSchedule({
  region: REGION, schedule: '15 3 * * *', timeZone: 'America/Sao_Paulo',
}, recover);

Object.assign(exports, require('./whatsapp'));
