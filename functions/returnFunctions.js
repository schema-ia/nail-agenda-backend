const {getFirestore, Timestamp} = require('firebase-admin/firestore');
const {onSchedule} = require('firebase-functions/v2/scheduler');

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

function serviceEnabled(service, cycle) {
  return service?.empresaId === cycle.empresaId && service.active !== false &&
    Number.isSafeInteger(service.returnIntervalDays) && service.returnIntervalDays > 0 &&
    (service.returnGeneration ?? 0) === cycle.serviceGeneration;
}

async function processEligible(db, now) {
  const eligible = db.collection('smartReturn').where('nextProcessAt', '<=', now)
    .where('nextProcessAt', '>', Timestamp.fromMillis(0)).orderBy('nextProcessAt');
  await forPages(eligible, (row) => db.runTransaction(async (tx) => {
    const cycle = (await tx.get(row.ref)).data();
    if (!cycle?.nextProcessAt || cycle.nextProcessAt.toMillis() > now.toMillis()) return;
    const service = (await tx.get(db.collection('service').doc(cycle.servicoId))).data();
    if (!serviceEnabled(service, cycle)) {
      tx.update(row.ref, {state: 'disabled', nextProcessAt: null});
      return;
    }
    const future = await tx.get(db.collection('appointment')
      .where('empresaId', '==', cycle.empresaId)
      .where('customerId', '==', cycle.customerId)
      .where('servicoId', '==', cycle.servicoId)
      .where('status', '==', 'Marcado')
      .where('start', '>', now).orderBy('start', 'desc').limit(1));
    tx.update(row.ref, {
      state: future.empty ? 'pending' : 'booked',
      nextProcessAt: future.empty ? null : future.docs[0].get('start'),
    });
  }));
}

exports.processarRetornosDiarios = onSchedule({
  region: 'southamerica-east1',
  schedule: '0 5 * * *',
  timeZone: 'America/Sao_Paulo',
  minInstances: 0,
  maxInstances: 1,
  concurrency: 1,
  memory: '256MiB',
  timeoutSeconds: 540,
  retryCount: 3,
  minBackoffSeconds: 60,
  maxBackoffSeconds: 600,
}, () => processEligible(getFirestore(), Timestamp.now()));
