'use strict';
// Offline operator tool. This file is outside the Firebase functions source.
const {createHash} = require('node:crypto');
const {normalizePhone,phoneRef} = require('../functions/customers');
const project = 'nail-agenda-d3b0c';

async function review(db, expected = null) {
  return db.runTransaction(async tx => {
    const rows = await tx.get(db.collection('customer').select('empresaId','ownerId','whatsapp').limit(401));
    if (rows.size > 400) throw Error('Volume acima do limite desta migração.');
    const stats = {total:rows.size,blank:0,invalid:0,unsafe:0,duplicateGroups:0,
      conflicts:0,normalize:0,create:0,correct:0};
    const groups = new Map(), salons = new Map(), changes = [];
    const digest = createHash('sha256');
    for (const row of rows.docs) {
      const {empresaId,ownerId,whatsapp} = row.data();
      digest.update(JSON.stringify([row.id,row.updateTime.seconds,row.updateTime.nanoseconds]));
      if (whatsapp == null || (typeof whatsapp==='string' && !whatsapp.trim())) {stats.blank++;continue;}
      const phone = normalizePhone(whatsapp);
      if (!phone) {stats.invalid++;continue;}
      const uid = empresaId ?? ownerId;
      if (typeof uid !== 'string' || !uid || uid.includes('/') || (ownerId!=null && ownerId!==uid)) {
        stats.unsafe++;continue;
      }
      if (!salons.has(uid)) salons.set(uid,await tx.get(db.collection('empresa').doc(uid)));
      const salon = salons.get(uid);
      if (salon.get('proprietariaUid')!==uid) {stats.unsafe++;continue;}
      const ref = phoneRef(salon.ref,phone);
      const group = groups.get(ref.path)||[];
      group.push({row,ref,phone,whatsapp});
      groups.set(ref.path,group);
    }
    for (const list of groups.values()) {
      if (list.length!==1) {stats.duplicateGroups++;continue;}
      const [{row,ref,phone,whatsapp}] = list;
      const index = await tx.get(ref);
      digest.update(JSON.stringify([ref.path,index.exists,index.get('customerId')]));
      if (index.exists && index.get('customerId')!==row.id) {stats.conflicts++;continue;}
      if (!index.exists) {
        changes.push(()=>tx.create(ref,{customerId:row.id}));stats.create++;
      } else stats.correct++;
      if (phone!==whatsapp) {
        changes.push(()=>tx.update(row.ref,{whatsapp:phone}));stats.normalize++;
      }
    }
    const revision = digest.digest('hex');
    const blocked = !!(stats.invalid || stats.unsafe || stats.duplicateGroups || stats.conflicts || changes.length>400);
    if (expected !== null) {
      if (blocked || (changes.length && expected!==revision)) throw Error('Revisão divergente ou conflito.');
      for (const write of changes) write();
    }
    return {stats,revision,blocked,writes:expected===null?0:changes.length};
  });
}
module.exports = {review};
if (require.main===module) {
  (async()=>{
    const admin = require('node:module').createRequire(require.resolve('../functions/package.json'))('firebase-admin');
    const [target,mode,revision,...rest] = process.argv.slice(2);
    if (target!==project || process.env.FIRESTORE_EMULATOR_HOST || rest.length ||
        !(mode==='--audit' && !revision || mode==='--apply' && /^[a-f0-9]{64}$/.test(revision||'') &&
          process.env.CONFIRM_PHONE_INDEX===project)) throw Error('Parâmetros inválidos.');
    const app=admin.initializeApp({projectId:project});
    try {
      const result=await review(app.firestore(),mode==='--apply'?revision:null);
      console.log(JSON.stringify(result));
      if (result.blocked) process.exitCode=2;
      if (mode==='--apply') {
        const verify=await review(app.firestore());
        console.log(JSON.stringify(verify.stats));
        if (verify.blocked || verify.stats.create || verify.stats.normalize) process.exitCode=2;
      }
    } finally {await app.delete();}
  })().catch(()=>{ console.error('Operação interrompida. Repita o diagnóstico antes de prosseguir.');process.exitCode=1; });
}
