const assert = require('node:assert/strict');
const {test, after} = require('node:test');
const {getFirestore, Timestamp} = require('firebase-admin/firestore');

if (!/^127\.0\.0\.1:\d+$/.test(process.env.FIRESTORE_EMULATOR_HOST ?? '')) throw Error('Use the Firestore emulator.');
process.env.GCLOUD_PROJECT = 'demo-smart-returns';
const {reserveAppointment} = require('../index');
const db = getFirestore();
const stamp = Timestamp.fromMillis;
const day = 86400000;
const minute = 60000;
const utcMidnight = Math.floor(Date.now() / day) * day;
const nextMonday = utcMidnight + (8 - new Date(utcMidnight).getUTCDay()) * day + 180 * minute;
const at = (weekday, hours, minutes = 0) => nextMonday + (weekday - 1) * day + (hours * 60 + minutes) * minute;
const dateKey = (weekday) => new Date(at(weekday, 0)).toISOString().slice(0, 10);

test('Expediente e conflitos são validados igualmente nos três planos', async (parent) => {
  for (const plan of ['gratuito','pro','equipe']) {
    await parent.test(plan, async () => {
      const uid = 'availability-' + plan;
      const professional = db.doc('profissional/' + uid);
      const customer = uid + '-customer';
      const service = uid + '-service';
      const booked = uid + '-existing';
      const setup = db.batch();
      setup.set(db.doc('empresa/' + uid), {nome: uid, proprietariaUid: uid});
      setup.set(professional, {nome: 'Profissional fictícia', rowKey: uid, empresaId: uid});
      setup.set(db.doc('customer/' + customer), {empresaId: uid, rowKey: customer, name: 'Cliente de teste'});
      setup.set(db.doc('service/' + service), {empresaId: uid, rowKey: service, name: 'Serviço de teste'});
      setup.set(db.doc('appointment/' + booked), {empresaId: uid, rowKey: booked, profissionalId: uid,
        status: 'Marcado', start: stamp(at(1, 9, 30)), end: stamp(at(1, 10, 10))});
      if (plan !== 'gratuito') setup.set(db.doc('mercadoPagoTestAccess/' + uid), {
        environment: 'test', paidPlan: plan, paidFrom: stamp(Date.now() - day), paidUntil: stamp(Date.now() + 60 * day),
      });
      await setup.commit();
      const reserve = (suffix, start, durationMinutes = 30, reschedule = false) =>
        reserveAppointment.run({responseVersion: 2, booking: {rowKey: uid + '-' + suffix, reschedule,
          profissionalId: uid, customerId: customer, servicoId: service, title: 'Atendimento fictício',
          total: 30, durationMinutes, start, end: start + durationMinutes * minute}}, {auth: {uid}});
      const expectCode = async (suffix, start, expected, duration, reschedule) =>
        assert.equal((await reserve(suffix, start, duration, reschedule)).code, expected, suffix);
      await expectCode('missing', at(1, 9), 'unavailable');
      await professional.update({workWeekConfigured: true, workWeek: [
        '1|540:720|780:1080','2|540:720|780:1080','3|540:720|780:1080','4|540:720|780:1080',
      ], workExceptions: [dateKey(3)+'|', dateKey(7)+'|600:660']});

      await expectCode('before', at(1, 8, 45), 'unavailable');
      await expectCode('occupied', at(1, 9, 15), 'unavailable');
      await expectCode('lunch', at(1, 12), 'unavailable');
      await expectCode('cross-lunch', at(1, 11, 45), 'unavailable', 45);
      await expectCode('close', at(1, 17, 45), 'unavailable');
      await expectCode('off-date', at(3, 9), 'unavailable');
      await expectCode('off-week', at(6, 9), 'unavailable');
      await expectCode('between-bookings', at(1, 9), 'saved');
      await expectCode('exact-end', at(4, 17, 30), 'saved');
      await expectCode('exception', at(7, 10), 'saved');
      await expectCode('self', at(1, 13), 'saved');
      await expectCode('self', at(1, 13, 15), 'saved', 30, true);
      await db.doc('appointment/' + booked).update({status: 'Cancelado'});
      await expectCode('after-cancel', at(1, 9, 30), 'saved');

      await professional.update({workWeek: ['2|540:720|700:900']});
      await expectCode('malformed', at(2, 9), 'unavailable');
      await professional.update({workWeekConfigured: false, workWeek: [], workExceptions: [dateKey(7)+'|600:660']});
      await expectCode('explicit-exception-only', at(7, 10, 30), 'saved');
    });
  }
});

after(() => require('firebase-admin').app().delete());
