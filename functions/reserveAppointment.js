const functions = require('firebase-functions/v1');
const admin = require('firebase-admin');
const {createHash} = require('node:crypto');
const {getFirestore, Timestamp, FieldValue} = require('firebase-admin/firestore');

const {normalizePhone, eligibility, notificationId, reminderTime, OUTBOX} = require('./whatsapp-policy');
const {pilotRef, enqueue} = require('./whatsapp-outbox');

if (admin.apps.length === 0) admin.initializeApp();

const unavailable = 'Horário indisponível para esta profissional. Escolha outro horário.';
const inactive = new Set(['Cancelado', 'Falta']);
const invalid = (message) => new functions.https.HttpsError('invalid-argument', message);

const outsideWorkHours = 'Este intervalo está fora do horário de trabalho da profissional. Escolha outro horário.';
const salonClock = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'America/Sao_Paulo', year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', second: '2-digit',
  fractionalSecondDigits: 3, hourCycle: 'h23',
});

function salonTime(milliseconds) {
  const parts = Object.fromEntries(salonClock.formatToParts(milliseconds)
    .map(({type, value}) => [type, value]));
  return {
    date: `${parts.year}-${parts.month}-${parts.day}`,
    minute: Number(parts.hour) * 60 + Number(parts.minute)
      + (Number(parts.second) * 1000 + Number(parts.fractionalSecond)) / 60000,
  };
}

function scheduleEntry(entries, key) {
  return Array.isArray(entries)
    ? entries.find((entry) => typeof entry === 'string' && entry.startsWith(`${key}|`))
    : undefined;
}

function withinWorkHours(professional, startMillis, endMillis) {
  const start = salonTime(startMillis);
  const exception = scheduleEntry(professional.workExceptions, start.date);
  if (!exception && professional.workWeekConfigured !== true) return true;

  const weekday = new Date(`${start.date}T00:00:00Z`).getUTCDay() || 7;
  const entry = exception ?? scheduleEntry(professional.workWeek, weekday);
  // The end is exclusive. Finishing at midnight is allowed for a range ending at 24:00.
  const last = salonTime(endMillis - 1);
  if (!entry || last.date !== start.date) return false;
  const ranges = [];
  for (const range of entry.split('|').slice(1)) {
    if (!/^\d{1,4}:\d{1,4}$/.test(range)) continue;
    const [from, until] = range.split(':').map(Number);
    if (from >= until || until > 1440) continue;
    if (ranges.at(-1)?.[1] === from) ranges.at(-1)[1] = until;
    else ranges.push([from, until]);
  }
  return ranges.some(([from, until]) => from <= start.minute && last.minute < until);
}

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

exports.reserveAppointment = functions.region('southamerica-east1').https.onCall(async (data, context) => {
  const empresaId = context.auth?.uid;
  if (!empresaId) {
    throw new functions.https.HttpsError('unauthenticated', 'Entre novamente para salvar.');
  }
  const booking = data?.booking ?? {};
  const {rowKey, reschedule, customerId, profissionalId, servicoId, title, total, durationMinutes} = booking;
  const newCustomer = booking.newCustomer;
  const name = typeof newCustomer?.name === 'string' ? newCustomer.name.trim().replace(/\s+/g, ' ') : '';
  const whatsapp = normalizePhone(newCustomer?.whatsapp);
  const reply = (result) => data?.responseVersion === 2 ? result : (result.message ?? '');
  if (![rowKey, profissionalId, servicoId].every(documentId)
      || (newCustomer == null ? !documentId(customerId) : customerId !== '')
      || typeof reschedule !== 'boolean' || typeof title !== 'string' || !title.trim()
      || !Number.isFinite(total) || total < 0
      || !Number.isSafeInteger(durationMinutes) || durationMinutes <= 0) {
    throw invalid('Confira a cliente, o serviço, a profissional, a duração e o valor.');
  }
  if (newCustomer != null &&
      (name.split(' ').filter((part) => /\p{L}/u.test(part)).length < 2)) {
    throw invalid('Informe o nome completo da cliente.');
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
    .update(JSON.stringify([empresaId, whatsapp || rowKey])).digest('hex');
  const newCustomerRef = newCustomerId == null ? null : customers.doc(newCustomerId);

  try {
    const result = await db.runTransaction(async (transaction) => {
      const [salonRecord, pilot] = await Promise.all([
        transaction.get(salon), transaction.get(pilotRef(db)),
      ]);
      if (salonRecord.get('proprietariaUid') !== empresaId) {
        throw new functions.https.HttpsError('permission-denied', 'Salão indisponível para esta conta.');
      }

      let reference = appointments.doc(rowKey);
      let before;
      if (reschedule) {
        const existing = await transaction.get(sameSalon('appointment', rowKey));
        if (existing.size !== 1 || existing.docs[0].get('paymentDate') != null
            || existing.docs[0].get('status') !== 'Marcado') {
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
      const professional = professionals.docs[0].data();
      if (start.toMillis() <= Date.now()) {
        return reply({code: 'unavailable', message: 'Este horário já passou. Escolha outro horário.'});
      }
      // The professional snapshot is read in the reservation transaction, so a
      // concurrent schedule edit invalidates this read before the write commits.
      if (!withinWorkHours(professional, start.toMillis(), end.toMillis())) {
        return reply({code: 'unavailable', message: outsideWorkHours});
      }
      let bookingCustomerId = customerId;
      let customerName;
      let linkedCustomer;
      if (newCustomerRef) {
        const phoneDocument = await transaction.get(newCustomerRef);
        const existingCustomers = whatsapp
          ? await transaction.get(customers.where('empresaId', '==', empresaId)) : null;
        const match = existingCustomers?.docs.find((entry) => normalizePhone(entry.get('whatsapp')) === whatsapp);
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
        linkedCustomer = {rowKey: newCustomerId, empresaId, ownerId: empresaId, name, whatsapp};
        if (newCustomer.whatsappConsent === true && whatsapp) {
          Object.assign(linkedCustomer, {
            whatsappConsent: true, whatsappConsentAt: Timestamp.now(),
            whatsappConsentSource: 'appointmentForm', whatsappConsentPhone: whatsapp,
          });
        }
      } else {
        const existingCustomers = await transaction.get(sameSalon('customer', customerId));
        if (existingCustomers.size !== 1) {
          throw invalid('Selecione uma cliente deste salão.');
        }
        linkedCustomer = existingCustomers.docs[0].data();
        customerName = linkedCustomer.name;
      }
      const serviceName = services.docs[0].get('name');
      const changes = {
        title, customer: customerName, customerId: bookingCustomerId,
        profissionalId, profissionalNome: professional.nome, servicoId,
        start, end, durationMinutes, total, returnDate,
        serviceSnapshot: before?.servicoId === servicoId ? (before.serviceSnapshot || serviceName) : serviceName,
      };
      const jobs = [];
      const scheduleChanged = !before || !before.start?.isEqual(start) || !before.end?.isEqual(end)
        || before.customerId !== bookingCustomerId || before.servicoId !== servicoId
        || before.profissionalId !== profissionalId;
      if (scheduleChanged) {
        const config = pilot.data();
        const version = (before?.whatsappVersion ?? 0) + 1;
        const state = config?.consumedBy && config.singleSend !== false
          ? 'disabled' : eligibility(config, empresaId, linkedCustomer, null, bookingCustomerId);
        Object.assign(changes, {
          whatsappVersion: version,
          whatsappConfirmation: state === 'pending' ? 'awaiting' : '',
          whatsappInitialStatus: state === 'disabled' ? '' : state,
          whatsappReminderStatus: '',
        });
        const now = Date.now();
        if (state === 'pending' && start.toMillis() > now) {
          const reminder = config.remindersEnabled === true
            ? reminderTime(start.toMillis(), now, config.reminderMinutes) : null;
          for (const [kind, millis] of [['initial', now], ['reminder', reminder]]) {
            if (millis == null) continue;
            const id = notificationId(empresaId, reference.id, version, kind);
            const ref = db.collection(OUTBOX).doc(id);
            const dueAt = Timestamp.fromMillis(millis);
            jobs.push({ref, dueAt});
            transaction.create(ref, {
              kind, dueAt, version, empresaId, appointmentId: reference.id,
              customerId: bookingCustomerId, phone: normalizePhone(linkedCustomer.whatsapp),
              service: serviceName, professional: changes.profissionalNome, state: 'pending',
            });
          }
          if (reminder != null) changes.whatsappReminderStatus = 'pending';
        }
      }
      if (newCustomerRef) transaction.create(newCustomerRef, linkedCustomer);
      for (const lock of locks) transaction.set(lock, {updatedAt: FieldValue.serverTimestamp()});
      if (reschedule) {
        transaction.update(reference, changes);
      } else {
        transaction.create(reference, {...changes, rowKey, empresaId, ownerId: empresaId, status: 'Marcado', returnStatus: 'Pendente'});
      }
      return {response: reply({code: 'saved', rowKey}), jobs};
    });
    if (!result?.jobs) return result;
    await Promise.allSettled(result.jobs.map(({ref, dueAt}) => enqueue(ref, dueAt)));
    return result.response;
  } catch (error) {
    if (error.code === 9) {
      functions.logger.error('Falha de pré-condição do Firestore em reserveAppointment', error.message);
      throw new functions.https.HttpsError('failed-precondition',
        'O Firebase ainda precisa habilitar o índice de horários para salvar a reserva.');
    }
    throw error;
  }
});
