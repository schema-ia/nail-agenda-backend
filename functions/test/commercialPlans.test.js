const {test, after} = require('node:test');
const assert = require('node:assert/strict');
const admin = require('firebase-admin');
const {getFirestore, Timestamp} = require('firebase-admin/firestore');
if (!/^127\.0\.0\.1:\d+$/.test(process.env.FIRESTORE_EMULATOR_HOST ?? '')) throw new Error('Emulador local obrigatório');
const project = 'demo-smart-returns';
process.env.GCLOUD_PROJECT = project;
const {reserveAppointment} = require('../index');
const {bookingMonth, bookingCount, plans, effectivePlan} = require('../commercialPlans');
const {createSubscription} = require('../mercadoPagoTest/subscriptions');
const db = getFirestore();
const workWeek = Array.from({length: 7}, (_, i) => (i + 1) + '|0:1440');
const now = Date.now();
const uid = 'plan-quota-qa';
const foreign = 'plan-isolation-qa';
const service = uid + '-service';
const customer = uid + '-customer';
const extra = uid + '-other';
const first = bookingMonth(now + 60 * 86400000);
const second = bookingMonth(first.end.toMillis());
const start = first.start.toMillis() + 5 * 86400000;
const ts = Timestamp.fromMillis;
const entitlement = db.doc('mercadoPagoTestAccess/'+uid);

async function booking(rowKey,start, options={}) {
  const {reschedule=false,professional=uid,caller=uid}=options;
  return reserveAppointment.run({responseVersion:2,booking:{rowKey, reschedule,
    customerId:customer,profissionalId:professional,servicoId:service,
    title:'Teste',start,end:start+900000,total:19,durationMinutes:15}}, {auth:{uid:caller}});
}
const getCount = async (month,tenant=uid) => (await bookingCount(db,tenant,month).get()).data().count;
const setPlan = (plan, until=now+86400000) => entitlement.set({
  environment:'test',paidPlan:plan,paidFrom:ts(now-86400000),paidUntil:ts(until),
});
const root=`projects/${project}/databases/(default)/documents`;
const base=`http://${process.env.FIRESTORE_EMULATOR_HOST}/v1/${root}`;
function jwt(id) {
  const seconds=Math.floor(now/1000);
  return [{alg:'none',typ:'JWT'},{sub:id,user_id:id,aud:project,
    iss:`https://securetoken.google.com/${project}`,iat:seconds-15,exp:seconds+3600,
    firebase:{sign_in_provider:'custom'}}].map(x=>Buffer.from(JSON.stringify(x)).toString('base64url')).join('.')+'.';
}
async function write(path, fields, expected, caller=uid, replace=false) {
  const update={name:`${root}/${path}`,fields:Object.fromEntries(Object.entries(fields).map(([k,v])=>
    [k,typeof v==='boolean'?{booleanValue:v}:{stringValue:v}]))};
  const response=await fetch(base+':commit',{method:'POST',
    headers:{Authorization:'Bearer '+jwt(caller),'Content-Type':'application/json'},
    body:JSON.stringify({writes:[{update,...(!replace && {updateMask:{fieldPaths:Object.keys(fields)}})}]})});
  assert.equal(response.status,expected,await response.text());
}
after(()=>admin.app().delete());

test('Planos comerciais e consumo de reservas', async () => {
  const batch=db.batch();
  for(const empresa of [uid,foreign]){
    batch.set(db.doc('empresa/'+empresa),{proprietariaUid:empresa,nome:empresa});
    batch.set(db.doc('profissional/'+empresa),{empresaId:empresa,rowKey:empresa,nome:'Proprietária',workWeekConfigured:true,workWeek});
  }
  batch.set(db.doc('profissional/'+extra),{empresaId:uid,rowKey:extra,nome:'Ana',bookingDisabled:true,workWeekConfigured:true,workWeek});
  batch.set(db.doc('customer/'+customer),{empresaId:uid,rowKey:customer,name:'Cliente'});
  batch.set(db.doc('service/'+service),{empresaId:uid,rowKey:service,name:'Manicure'});
  for(let i=0;i<29;i++){
    const time=first.start.toMillis()+3600000+i*900000;
    batch.set(db.doc(`appointment/${uid}-old-${i}`),{empresaId:uid,ownerId:uid,rowKey:`${uid}-old-${i}`,
      profissionalId:uid,customerId:customer,servicoId:service,start:ts(time),end:ts(time+900000),
      total:19,durationMinutes:15,status:['Marcado','Concluído','Falta'][i%3]});
  }
  batch.set(db.doc('appointment/'+uid+'-cancelled'),{empresaId:uid,status:'Cancelado',start:first.start});
  await batch.commit();
  const status=(op,request=uid,params={})=>createSubscription({db,api:()=>assert.fail('No provider needed'),
    settings:{},now:()=>now},{auth:{uid:request},data:{operation:op,...params}});

  assert.equal((await status('status')).effectivePlan,'gratuito');
  assert.equal(await getCount(first),29);
  assert.equal(await getCount(first,foreign),0);
  const pair=await Promise.all([booking(uid+'-last-a',start),booking(uid+'-last-b',start+3600000)]);
  assert.deepEqual(pair.map(result=>result.code).sort(),['monthly-limit','saved']);
  const saved=pair.find(result=>result.code==='saved').rowKey;
  assert.equal(await getCount(first),30);
  assert.equal((await booking(uid+'-over',start+7200000)).code,'monthly-limit');
  assert.equal((await booking(saved,start+7200000,{reschedule:true})).code,'saved');
  assert.equal(await getCount(first),30);
  assert.equal((await booking(saved,second.start.toMillis()+7200000,{reschedule:true})).code,'saved');
  assert.equal(await getCount(first),29);
  assert.equal(await getCount(second),1);
  await write('appointment/'+saved,{status:'Cancelado'},200);
  assert.equal(await getCount(second),0);
  assert.equal((await booking(uid+'-second',second.start.toMillis()+7200000)).code,'saved');
  assert.equal(bookingMonth(first.end.toMillis()-1).key,first.key);
  assert.equal(bookingMonth(first.end.toMillis()).key,second.key);

  await write('profissional/'+extra,{bookingDisabled:false},403);
  await write('profissional/'+uid+'-extra',{empresaId:uid,rowKey:uid+'-extra',nome:'Extra'},403,uid,true);
  await write('mercadoPagoTestAccess/'+uid,{paidPlan:'equipe'},403);
  await assert.rejects(status('finance',uid,{category:'open',from:first.start.toMillis(),until:first.end.toMillis(),professionalId:''}),{code:'permission-denied'});

  await setPlan('pro');
  assert.equal((await status('status')).effectivePlan,'pro');
  assert.equal((await booking(uid+'-over',start+7200000)).code,'saved');
  assert.equal((await booking(uid+'-extra-pro',start+10800000)).code,'saved');
  assert.equal(await getCount(first),31);
  assert.equal((await booking(uid+'-on-extra',start+14400000,{professional:extra})).code,'professional-limit');
  await assert.rejects(status('finance',uid,{category:'open',from:first.start.toMillis(),until:first.end.toMillis(),professionalId:uid}),{code:'permission-denied'});
  assert.equal((await status('finance',uid,{category:'open',from:first.start.toMillis(),until:first.end.toMillis(),professionalId:''})).entries.length,10);

  await setPlan('equipe');
  assert.equal(plans.equipe.professionals,null);
  await write('profissional/'+extra,{bookingDisabled:false},200);
  await Promise.all(Array.from({length:6},(_,i)=>write('profissional/'+uid+'-team-'+i,
    {empresaId:uid,rowKey:uid+'-team-'+i,nome:'Profissional'},200,uid,true)));
  assert.equal((await booking(uid+'-on-extra',start+14400000,{professional:extra})).code,'saved');
  assert.equal((await status('finance',uid,{category:'open',from:first.start.toMillis(),until:first.end.toMillis(),professionalId:uid})).entries.length,10);
  await entitlement.update({subscriptionStatus:'cancelled'});
  assert.equal((await status('status')).effectivePlan,'equipe');
  await entitlement.update({paidUntil:ts(now-1)});
  assert.equal((await status('status')).effectivePlan,'gratuito');
  assert.equal(effectivePlan((await entitlement.get()).data(),now-2),'equipe');
  await write('empresa/'+uid,{bookingProfessionalId:extra},200);
  assert.equal((await booking(uid+'-owner-locked',second.start.toMillis()+14400000)).code,'professional-limit');
  assert.equal((await booking(uid+'-keep-one',second.start.toMillis()+14400000,{professional:extra})).code,'saved');
  assert.equal((await db.collection('profissional').where('empresaId','==',uid).get()).size,8);
  assert.equal((await booking(uid+'-isolation',start+14400000,{caller:foreign})).code,'professional-limit');
  assert.equal((await db.doc('appointment/'+uid+'-isolation').get()).exists,false);
  await write('empresa/'+uid,{paidPlan:'equipe'},403);
  await write('empresa/'+uid,{bookingProfessionalId:foreign},403);
});
