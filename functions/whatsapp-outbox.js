const {getFirestore, Timestamp} = require('firebase-admin/firestore');
const {getFunctions} = require('firebase-admin/functions');
const {WINDOW, REGION, OUTBOX} = require('./whatsapp-policy');

const pilotRef = (db) => db.doc('whatsappConfig/pilot');

async function enqueue(ref, dueAt) {
  const delay = dueAt.toMillis() - Date.now();
  if (delay > WINDOW) return;
  const queue = getFunctions().taskQueue('locations/' + REGION + '/functions/sendWhatsAppNotifications');
  try {
    await queue.enqueue({id: ref.id}, {
      id: ref.id, scheduleTime: new Date(Math.max(Date.now(), dueAt.toMillis())), dispatchDeadlineSeconds: 60,
    });
  } catch (error) {
    if (error.code !== 'functions/task-already-exists') throw error;
  }
  await ref.firestore.runTransaction(async (tx) => {
    if ((await tx.get(ref)).get('state') === 'pending') tx.update(ref, {state: 'queued'});
  });
}

async function recover() {
  const db = getFirestore();
  const due = await db.collection(OUTBOX).where('state', '==', 'pending')
    .where('dueAt', '<=', Timestamp.fromMillis(Date.now() + WINDOW))
    .orderBy('dueAt').get();
  let failed = false;
  for (const doc of due.docs) {
    try {
      await enqueue(doc.ref, doc.get('dueAt'));
    } catch {
      failed = true;
    }
  }
  if (failed) throw new Error('Há avisos pendentes de enfileiramento.');
}

module.exports = {pilotRef, enqueue, recover};
