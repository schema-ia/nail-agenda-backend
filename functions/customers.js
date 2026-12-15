const {createHash} = require('node:crypto');
const {Timestamp, Filter} = require('firebase-admin/firestore');
const {HttpsError} = require('firebase-functions/v1').https;

function normalizePhone(value) {
  const raw = typeof value === 'string' ? value.trim() : '';
  if (!/^\+?[\d().\s-]+$/.test(raw)) return '';
  const digits = raw.replace(/\D/g, '');
  if (raw.startsWith('+') && (!digits.startsWith('55') || digits.length < 12)) return '';
  const national = digits.length > 11 && digits.startsWith('55') ? digits.slice(2) : digits;
  return /^[1-9][1-9](?:9\d{8}|[2-5]\d{7})$/.test(national) ? '55' + national : '';
}

function checkedPhone(value) {
  if (value == null || (typeof value === 'string' && !value.trim())) return '';
  const phone = normalizePhone(value);
  if (!phone) throw new HttpsError('invalid-argument', 'Informe um WhatsApp brasileiro válido com DDD.');
  return phone;
}

function belongs(doc, uid) {
  return doc.exists && (doc.get('empresaId') ?? doc.get('ownerId')) === uid;
}

function result(doc) {
  return {code: 'duplicate', message: 'Já existe uma cliente com este WhatsApp no salão.',
    rowKey: doc.id, customerId: doc.get('rowKey') || doc.id,
    customerName: doc.get('name') || '', whatsapp: doc.get('whatsapp') || ''};
}

// A single read/write key serializes form saves, edits and reservations.
// No backfill: existing formatted numbers are checked on an index miss.
function phoneRef(salon, phone) {
  return salon.collection('bookingLocks').doc('phone_' + createHash('sha256')
    .update(JSON.stringify([salon.id, phone])).digest('hex'));
}

async function checkPhone(tx, salon, phone, exclude = '') {
  if (!phone) return {};
  const lock = phoneRef(salon, phone);
  const customers = salon.firestore.collection('customer');
  const linked = (await tx.get(lock)).get('customerId');
  if (linked && linked !== exclude) {
    const known = await tx.get(customers.doc(linked));
    if (belongs(known, salon.id) && normalizePhone(known.get('whatsapp')) === phone) {
      return {duplicate: result(known)};
    }
  }
  const scope = Filter.or(Filter.where('empresaId', '==', salon.id), Filter.where('ownerId', '==', salon.id));
  const legacy = await tx.get(customers.where(scope).select('empresaId','ownerId','whatsapp','name','rowKey'));
  const match = legacy.docs.find(doc => doc.id !== exclude && belongs(doc, salon.id) &&
      normalizePhone(doc.get('whatsapp')) === phone);
  return match ? {duplicate: result(match)} : {lock};
}

async function customerOperation(db, uid, data) {
  const salon = db.collection('empresa').doc(uid);
  const phone = checkedPhone(data.whatsapp);
  const search = data.operation === 'findCustomer';
  if (search && !phone) throw new HttpsError('invalid-argument', 'Informe o WhatsApp com DDD.');
  const id = data.documentId;
  if (!search && (typeof id !== 'string' || !id.trim() || id.includes('/') || ['.','..'].includes(id) ||
      Buffer.byteLength(id)>1500 || typeof data.edit !== 'boolean' || typeof data.name !== 'string' ||
      !data.name.trim() || typeof data.address !== 'string' || typeof data.cpf !== 'string' ||
      (data.birthDate != null && !Number.isSafeInteger(data.birthDate)))) {
    throw new HttpsError('invalid-argument','Confira os dados da cliente.');
  }
  return db.runTransaction(async tx => {
    if ((await tx.get(salon)).get('proprietariaUid') !== uid) {
      throw new HttpsError('permission-denied','Salão indisponível.');
    }
    if (search) return (await checkPhone(tx,salon,phone)).duplicate ?? {code:'not-found',message:'Nenhuma cliente encontrada.'};
    const ref = db.collection('customer').doc(id);
    const before = await tx.get(ref);
    if (data.edit ? !belongs(before,uid) : before.exists) {
      throw new HttpsError('failed-precondition','Confira a ficha da cliente e tente novamente.');
    }
    const oldPhone = normalizePhone(before.get('whatsapp'));
    const {duplicate, lock} = await checkPhone(tx,salon,phone,id);
    if (duplicate) return duplicate;
    if (oldPhone && oldPhone !== phone) {
      const previous = phoneRef(salon,oldPhone);
      if ((await tx.get(previous)).get('customerId') === id) tx.delete(previous);
    }
    if (lock) tx.set(lock,{customerId:id});
    const fields = {name:data.name.trim(),whatsapp:phone,address:data.address,cpf:data.cpf,
      birthDate:data.birthDate == null ? null : Timestamp.fromMillis(data.birthDate)};
    if (data.edit) tx.update(ref,fields);
    else tx.create(ref,{...fields,ownerId:uid,empresaId:uid,rowKey:id});
    return {code:'saved',rowKey:id,customerId:before.get('rowKey')||id};
  });
}

module.exports = {phoneRef, checkedPhone, checkPhone, customerOperation, belongs, normalizePhone};
