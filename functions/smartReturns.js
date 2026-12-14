const {createHash} = require('node:crypto');
const {isDeepStrictEqual} = require('node:util');
const {getFirestore, Timestamp} = require('firebase-admin/firestore');
const {interval, salonDay, projectReturn} = require('./returnState');

const controls = 'smartReturn';
const idValid = (value) => typeof value === 'string' && value.trim().length > 0 &&
  Buffer.byteLength(value) <= 1500 && !value.includes('/') && !['.', '..'].includes(value) &&
  !/^__.*__$/.test(value);

function pairOf(data) {
  if (!data || ![data.empresaId, data.customerId, data.servicoId].every(idValid)) return null;
  return {empresaId: data.empresaId, customerId: data.customerId, servicoId: data.servicoId};
}

function keyFor(pair) {
  return createHash('sha256').update(JSON.stringify([pair.empresaId, pair.customerId, pair.servicoId])).digest('hex');
}

function sameSalon(db, collection, empresaId, rowKey) {
  return db.collection(collection).where('empresaId', '==', empresaId)
    .where('rowKey', '==', rowKey).limit(2);
}

async function readService(db, tx, pair) {
  const match = await tx.get(sameSalon(db, 'service', pair.empresaId, pair.servicoId));
  return match.size === 1 ? match.docs[0].data() : undefined;
}

async function planReturn(db, tx, pair, {change, service, previousSnapshot, override, now = Date.now()} = {}) {
  const ref = db.collection(controls).doc(keyFor(pair));
  const [old, config] = await Promise.all([
    previousSnapshot ?? tx.get(ref),
    service ?? readService(db, tx, pair),
  ]);
  const save = (next) => () => {
    if (next == null && old.exists) tx.delete(ref);
    if (next != null) {
      const value = {...next, returnId: ref.id};
      if (!isDeepStrictEqual(old.data(), value)) tx.set(ref, value);
    }
  };
  if (!interval(config)) {
    return save(old.exists ? {
      ...old.data(), state: 'disabled', listed: false, nextProcessAt: null,
    } : null);
  }

  const appointmentPair = db.collection('appointment')
    .where('empresaId', '==', pair.empresaId).where('customerId', '==', pair.customerId)
    .where('servicoId', '==', pair.servicoId);
  const timestamp = Timestamp.fromMillis(now);
  const [completed, active] = await Promise.all([
    tx.get(appointmentPair.where('status', '==', 'Concluído').where('start', '<=', timestamp)
      .orderBy('start', 'desc').limit(2)),
    tx.get(appointmentPair.where('status', '==', 'Marcado').where('start', '>', timestamp)
      .orderBy('start', 'desc').limit(2)),
  ]);
  const candidate = change?.after;
  const updatedStart = candidate?.start?.toMillis();
  const inPair = candidate && keyFor(pairOf(candidate) ?? {}) === keyFor(pair);
  function latest(rows, includeChange) {
    const first = rows.docs.find((row) => row.id !== change?.id);
    const start = first?.get('start').toMillis();
    if (includeChange && (!first || updatedStart > start || (updatedStart === start && change.id > first.id))) {
      return {...candidate, id: change.id, start: updatedStart};
    }
    return first && {...first.data(), id: first.id, start};
  }
  const last = latest(completed, inPair && candidate.status === 'Concluído' && updatedStart <= now);
  const future = latest(active, inPair && candidate.status === 'Marcado' && updatedStart > now)?.start;
  const previous = old.data();
  // Apply the action only to the same appointment cycle that was displayed.
  const eligible = previous?.listed && last?.id === previous?.lastAppointmentId && future == null;
  const adjusted = override && eligible ? override(previous, now) : previous;
  return save(projectReturn(pair, config, last, future, adjusted, now));
}

async function planAppointmentChange(db, tx, id, before, after, knownService) {
  const pairs = new Map();
  for (const pair of [pairOf(before), pairOf(after)]) {
    if (pair) pairs.set(keyFor(pair), pair);
  }
  const next = pairOf(after);
  const saves = await Promise.all([...pairs.values()].map((pair) =>
    planReturn(db, tx, pair, {
      change: {id, after},
      service: next?.servicoId === pair.servicoId ? knownService : undefined,
    })));
  return () => saves.forEach((save) => save());
}

async function reconcile(pair, options) {
  const db = getFirestore();
  await db.runTransaction(async (tx) => {
    const save = await planReturn(db, tx, pair, options);
    save();
  });
}

async function forPages(query, handle) {
  let cursor;
  while (true) {
    const page = await (cursor ? query.startAfter(cursor) : query).limit(100).get();
    if (page.empty) return;
    for (let offset = 0; offset < page.size; offset += 10) {
      await Promise.all(page.docs.slice(offset, offset + 10).map(handle));
    }
    if (page.size < 100) return;
    cursor = page.docs.at(-1);
  }
}

module.exports = {
  controls, idValid, keyFor, pairOf, planAppointmentChange, reconcile, planReturn,
  sameSalon, forPages, salonDay,
};
