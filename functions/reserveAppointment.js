const functions = require('firebase-functions/v1');
const admin = require('firebase-admin');
const {createHash} = require('node:crypto');
const {getFirestore, Timestamp, FieldValue} = require('firebase-admin/firestore');

if (admin.apps.length === 0) admin.initializeApp();

const unavailable = 'Horário indisponível para esta profissional. Escolha outro horário.';
const inactive = new Set(['Cancelado', 'Falta']);
const invalid = (message) => new functions.https.HttpsError('invalid-argument', message);

function documentId(value) {
  return typeof value === 'string' && value.trim().length > 0
    && Buffer.byteLength(value) <= 1500 && !value.includes('/')
    && value !== '.' && value !== '..' && !/^__.*__$/.test(value);
}

function timestamp(milliseconds) {
  if (!Number.isSafeInteger(milliseconds)) {
    throw invalid('Informe datas válidas para o atendimento.');
  }
  try {
    return Timestamp.fromMillis(milliseconds);
  } catch {
    throw invalid('Informe datas válidas para o atendimento.');
  }
}

function normalizeWhatsApp(value) {
  const digits = typeof value === 'string' ? value.replace(/\D/g, '') : '';
  if (digits.length === 10 || digits.length === 11) return '55' + digits;
  return /^55\d{10,11}$/.test(digits) ? digits : '';
}

exports.reserveAppointment = functions.region('southamerica-east1').https.onCall(async (data, context) => {
  const empresaId = context.auth?.uid;
  if (!empresaId) {
    throw new functions.https.HttpsError('unauthenticated', 'Entre novamente para salvar.');
  }
  const booking = data?.booking ?? {};
  const {rowKey, reschedule, customerId, profissionalId, servicoId, title, total, durationMinutes} = booking;
  const newCustomer = booking.newCustomer;
  const name = typeof newCustomer?.name === 'string' ? newCustomer.name.trim().replace(/\s+/g, ' ') : '';
  const whatsapp = normalizeWhatsApp(newCustomer?.whatsapp);
  const reply = (result) => data?.responseVersion === 2 ? result : (result.message ?? '');
  if (![rowKey, profissionalId, servicoId].every(documentId)
      || (newCustomer == null ? !documentId(customerId) : customerId !== '')
      || typeof reschedule !== 'boolean' || typeof title !== 'string' || !title.trim()
      || !Number.isFinite(total) || total < 0
      || !Number.isSafeInteger(durationMinutes) || durationMinutes <= 0) {
    throw invalid('Confira a cliente, o serviço, a profissional, a duração e o valor.');
  }
  if (newCustomer != null &&
      (name.split(' ').filter((part) => /\p{L}/u.test(part)).length < 2 || !whatsapp)) {
    throw invalid('Informe o nome completo e um WhatsApp com DDD.');
  }
  const start = timestamp(booking.start);
  const end = timestamp(Math.max(booking.end, booking.start + durationMinutes * 60000));
  const returnDate = timestamp(booking.returnDate);
  if (!Number.isSafeInteger(booking.end) || booking.end <= booking.start) {
    throw invalid('O término precisa ser posterior ao início.');
  }

  const db = getFirestore();
  const appointments = db.collection('appointment');
  const customers = db.collection('customer');
  const salon = db.collection('empresa').doc(empresaId);
  const sameSalon = (collection, key) => db.collection(collection)
    .where('empresaId', '==', empresaId).where('rowKey', '==', key).limit(2);
  const conflicts = appointments.where('empresaId', '==', empresaId)
    .where('profissionalId', '==', profissionalId).where('end', '>', start);
  // A deterministic document gives concurrent requests for the same phone
  // a shared transaction read even when they reserve different professionals.
  const newCustomerId = newCustomer == null ? null : 'customer_' + createHash('sha256')
    .update(JSON.stringify([empresaId, whatsapp])).digest('hex');
  const newCustomerRef = newCustomerId == null ? null : customers.doc(newCustomerId);

  try {
    return await db.runTransaction(async (transaction) => {
      const salonRecord = await transaction.get(salon);
      if (salonRecord.get('proprietariaUid') !== empresaId) {
        throw new functions.https.HttpsError('permission-denied', 'Salão indisponível para esta conta.');
      }

      let reference = appointments.doc(rowKey);
      let before;
      if (reschedule) {
        const existing = await transaction.get(sameSalon('appointment', rowKey));
        if (existing.size !== 1 || existing.docs[0].get('paymentDate') != null) {
          throw new functions.https.HttpsError('failed-precondition', 'Este atendimento não pode mais ser reagendado.');
        }
        reference = existing.docs[0].ref;
        before = existing.docs[0].data();
      } else {
        const existing = await transaction.get(reference);
        if (existing.exists) {
          const saved = existing.data();
          if (saved.empresaId === empresaId && saved.customerId === (newCustomerId ?? customerId)
            && saved.profissionalId === profissionalId && saved.servicoId === servicoId
            && saved.start?.isEqual(start) && saved.end?.isEqual(end)
            && saved.title === title && saved.total === total && saved.durationMinutes === durationMinutes
            && saved.returnDate?.isEqual(returnDate)) {
            return reply({code: 'saved', rowKey});
          }
          throw new functions.https.HttpsError('failed-precondition',
            'Este agendamento já foi salvo com outros dados. Confira na Agenda.');
        }
      }

      // Every reservation writes the professional's lock, including moves
      // between professionals. A competing transaction must observe that write.
      const professionalIds = new Set([profissionalId]);
      if (before && documentId(before.profissionalId)) professionalIds.add(before.profissionalId);
      const locks = [...professionalIds].sort().map((id) => salon.collection('bookingLocks').doc(id));
      for (const lock of locks) await transaction.get(lock);

      const existingBookings = await transaction.get(conflicts);
      if (existingBookings.docs.some((entry) =>
        entry.id !== reference.id && !inactive.has(entry.get('status'))
        && entry.get('start')?.toMillis() < end.toMillis())) {
        return reply({code: 'unavailable', message: unavailable});
      }

      const [professionals, services] = await Promise.all([
        transaction.get(sameSalon('profissional', profissionalId)),
        transaction.get(sameSalon('service', servicoId)),
      ]);
      if ([professionals, services].some((rows) => rows.size !== 1)) {
        throw invalid('Selecione a cliente, o serviço e a profissional deste salão.');
      }
      let bookingCustomerId = customerId;
      let customerName;
      if (newCustomerRef) {
        const phoneDocument = await transaction.get(newCustomerRef);
        const existingCustomers = await transaction.get(customers.where('empresaId', '==', empresaId));
        const match = existingCustomers.docs.find((entry) => normalizeWhatsApp(entry.get('whatsapp')) === whatsapp);
        if (match) {
          return reply({
            code: 'duplicate',
            message: 'Já existe uma cliente com este WhatsApp no salão.',
            customerId: match.get('rowKey') || match.id,
            customerName: match.get('name'),
            whatsapp: match.get('whatsapp'),
          });
        }
        if (phoneDocument.exists) {
          throw new functions.https.HttpsError('failed-precondition',
            'Não foi possível cadastrar este WhatsApp. Confira a ficha da cliente.');
        }
        bookingCustomerId = newCustomerId;
        customerName = name;
      } else {
        const existingCustomers = await transaction.get(sameSalon('customer', customerId));
        if (existingCustomers.size !== 1) {
          throw invalid('Selecione uma cliente deste salão.');
        }
        customerName = existingCustomers.docs[0].get('name');
      }
      const serviceName = services.docs[0].get('name');
      const changes = {
        title, customer: customerName, customerId: bookingCustomerId,
        profissionalId, profissionalNome: professionals.docs[0].get('nome'), servicoId,
        start, end, durationMinutes, total, returnDate,
        serviceSnapshot: before?.servicoId === servicoId ? (before.serviceSnapshot || serviceName) : serviceName,
      };
      if (newCustomerRef) {
        transaction.create(newCustomerRef, {rowKey: newCustomerId, empresaId, ownerId: empresaId, name, whatsapp});
      }
      for (const lock of locks) transaction.set(lock, {updatedAt: FieldValue.serverTimestamp()});
      if (reschedule) {
        transaction.update(reference, changes);
      } else {
        transaction.create(reference, {...changes, rowKey, empresaId, ownerId: empresaId, status: 'Marcado', returnStatus: 'Pendente'});
      }
      return reply({code: 'saved', rowKey});
    });
  } catch (error) {
    if (error.code === 9) {
      functions.logger.error('Falha de pré-condição do Firestore em reserveAppointment', error.message);
      throw new functions.https.HttpsError('failed-precondition',
        'O Firebase ainda precisa habilitar o índice de horários para salvar a reserva.');
    }
    throw error;
  }
});
