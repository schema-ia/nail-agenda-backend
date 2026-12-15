const {test, after} = require('node:test');
const assert = require('node:assert/strict');
const admin = require('firebase-admin');
const {getFirestore, Timestamp} = require('firebase-admin/firestore');

if (!/^127\.0\.0\.1:\d+$/.test(process.env.FIRESTORE_EMULATOR_HOST ?? '')) {
  throw new Error('Run this suite against a local Firestore emulator.');
}
const project = 'demo-smart-returns';
process.env.GCLOUD_PROJECT = project;
const functions = require('../index');
const db = getFirestore();
const root = `projects/${project}/databases/(default)/documents`;
const base = `http://${process.env.FIRESTORE_EMULATOR_HOST}/v1/${root}`;
const day = 86400000;
const now = Date.now();
const time = (offset) => Timestamp.fromMillis(now + offset * day);
const doc = (path) => db.doc(path);
const company = 'integrity-qa';
function auth(uid) {
  const body = {sub: uid, user_id: uid, aud: project, iss: `https://securetoken.google.com/${project}`,
    iat: Math.floor(now / 1000) - 15, exp: Math.floor(now / 1000) + 3600,
    firebase: {sign_in_provider: 'custom'}};
  return 'Bearer ' + [{alg: 'none', typ: 'JWT'}, body]
    .map((x) => Buffer.from(JSON.stringify(x)).toString('base64url')).join('.') + '.';
}

function firestoreValue(value) {
  if (Array.isArray(value)) return {arrayValue:{values:value.map(firestoreValue)}};
  if (value instanceof Timestamp) return {timestampValue: value.toDate().toISOString()};
  if (value === null) return {nullValue: null};
  if (typeof value === 'number') return Number.isInteger(value)
    ? {integerValue: String(value)} : {doubleValue: value};
  if (typeof value === 'boolean') return {booleanValue: value};
  return {stringValue: value};
}

function write(path, data, mask = Object.keys(data)) {
  const fields = Object.fromEntries(Object.entries(data).map(([name, value]) => [name, firestoreValue(value)]));
  const update = {name: `${root}/${path}`, fields};
  return mask === null ? {update} : {update, updateMask: {fieldPaths: mask}};
}

async function commit(writes, expected = 200, uid = company) {
  const response = await fetch(base + ':commit', {
    method: 'POST',
    headers: {Authorization: auth(uid), 'Content-Type': 'application/json'},
    body: JSON.stringify({writes}),
  });
  assert.equal(response.status, expected, await response.text());
}

const {effectivePlan, bookingMonth} = require('../commercialPlans');
const invoke=(payload,uid=company)=>functions.reserveAppointment.run({responseVersion:2,...payload},{auth:{uid}});
const form=(id,whatsapp,edit=false,uid)=>invoke({operation:'saveCustomer',documentId:id,edit,name:'Teste Local',cpf:'',address:'',whatsapp},uid);
const lookup=(whatsapp,uid)=>invoke({operation:'findCustomer',whatsapp},uid);
const another='integrity-other';
const pro=doc('profissional/'+company);
const week=Array.from({length:7},(_,i)=>(i+1)+'|0:1440');
const phone='(11) 90000-0101';
const canonical='5511900000101';
const nextYear=new Date(now).getUTCFullYear()+2;
const midnight=Date.UTC(nextYear,0,1,3);
const booking=(rowKey,start,extra={})=>invoke({booking:{rowKey,customerId:'integrity-person',profissionalId:company,
  servicoId:'integrity-service',title:'Teste',total:10,reschedule:false,durationMinutes:30,start,end:start+1800000,...extra}});
after(async()=>admin.app().delete());

test('vigência por instante e virada civil em São Paulo',()=>{
 const access={environment:'test',paidPlan:'equipe',paidFrom:Timestamp.fromMillis(midnight-day),
  paidUntil:Timestamp.fromMillis(midnight),nextPaidPlan:'pro',nextPaidFrom:Timestamp.fromMillis(midnight),
  nextPaidUntil:Timestamp.fromMillis(midnight+day),subscriptionStatus:'cancelled'};
 assert.equal(effectivePlan(access,midnight-1),'equipe');
 assert.equal(effectivePlan(access,midnight),'pro');
 assert.equal(effectivePlan(access,midnight+day),'gratuito');
 assert.equal(effectivePlan({...access,courtesyUntil:Timestamp.fromMillis(midnight+1)},midnight),'equipe');
 assert.equal(bookingMonth(midnight-1).key,(nextYear-1)+'-12');
 assert.equal(bookingMonth(midnight).key,nextYear+'-01');
 assert.equal(bookingMonth(midnight).start.toMillis(),midnight);
 assert.equal(bookingMonth(midnight).end.toMillis(),Date.UTC(nextYear,1,1,3));
});

test('operações do salão',async t=>{
 for (const uid of [company,another]) await doc('empresa/'+uid).set({nome:'Teste',proprietariaUid:uid});
 await pro.set({nome:'Teste',rowKey:company,empresaId:company});
 await doc('customer/integrity-person').set({name:'Teste',rowKey:'integrity-person',empresaId:company});
 await doc('service/integrity-service').set({name:'Teste',rowKey:'integrity-service',empresaId:company,active:true,returnIntervalDays:15});
 await t.test('salvar, reler, proteger e recalcular expediente',async()=>{
  const hours={workWeekConfigured:true,workWeek:week,workExceptions:[nextYear+'-01-02|']};
  const path=pro.path;
  await commit([write(path,hours)]);
  await commit([write(path,{workWeek:[]})],403,another);
  const reopened=(await doc(path).get()).data();
  assert.deepEqual(reopened.workWeek,week);
  assert.deepEqual(reopened.workExceptions,hours.workExceptions);
  assert.equal((await booking('integrity-cross',midnight-60000)).code,'unavailable');
  assert.equal((await booking('integrity-end',midnight-1800000)).code,'saved');
  assert.equal((await booking('integrity-start',midnight)).code,'saved');
  assert.equal((await booking('integrity-closed',midnight+day)).code,'unavailable');
  await commit([write(path,{workExceptions:[nextYear+'-01-02|480:720|780:1080']})]);
  assert.equal((await booking('integrity-break',midnight+day+12*3600000)).code,'unavailable');
  assert.equal((await booking('integrity-open',midnight+day+13*3600000)).code,'saved');
 });
 await t.test('cadastros simultâneos, máscaras, isolamento, edição e telefone liberado',async()=>{
  const results=await Promise.all([form('int-one',phone),form('int-two','+55 11 90000-0101')]);
  assert.deepEqual(results.map(r=>r.code).sort(),['duplicate','saved']);
  const chosen=results.find(r=>r.code==='saved').customerId;
  assert.equal((await lookup('11900000101')).customerId,chosen);
  assert.equal((await lookup(canonical)).customerId,chosen);
  assert.equal((await form('int-other',phone,false,another)).code,'saved');
  assert.equal((await form('int-third','11900000102')).code,'saved');
  assert.equal((await form('int-third',phone,true)).code,'duplicate');
  assert.equal((await form(chosen,'11900000103',true)).code,'saved');
  assert.equal((await form('int-reuse',phone)).code,'saved');
  await assert.rejects(form('int-other',phone,true));
  await assert.rejects(form('int-bad','+1 999'));
  await commit([write('customer/int-third',{whatsapp:canonical})],403);
  await commit([write('customer/int-bypass',{name:'Teste',rowKey:'int-bypass',empresaId:company,ownerId:company,whatsapp:canonical},null)],403);
  const legacy={name:'Teste Antigo',empresaId:company,rowKey:'int-old',whatsapp:'(11) 90000-0109'};
  await doc('customer/int-old').set(legacy);
  const {review}=require('../../tools/phone-index');
  const audit=await review(db);
  assert.equal(audit.blocked,false);
  assert.equal(audit.stats.normalize,1);
  assert.equal(audit.writes,0);
  assert.deepEqual((await doc('customer/int-old').get()).data(),legacy);
  await assert.rejects(review(db,'outdated'));
  await doc('customer/int-conflict').set({...legacy,whatsapp:'5511900000109'});
  assert.equal((await review(db)).stats.duplicateGroups,1);
  await assert.rejects(review(db,audit.revision));
  await doc('customer/int-conflict').delete();
  const done=await review(db,audit.revision);
  assert.equal(done.writes,2);
  assert.equal((await review(db,audit.revision)).writes,0);
  assert.equal((await form('int-copy','+55 11 90000-0109')).customerId,'int-old');
  assert.deepEqual((await doc('customer/int-old').get()).data(),{...legacy,whatsapp:'5511900000109'});
 });
 await t.test('reserva e edição concorrentes compartilham o telefone',async()=>{
  const attempts=await Promise.all([form('int-third','11900000104',true),
    booking('int-cross-entry',midnight+10*3600000,{customerId:'',newCustomer:{name:'Teste Local',whatsapp:'+55 (11) 90000-0104'}})]);
  assert.deepEqual(attempts.map(r=>r.code).sort(),['duplicate','saved']);
  const same=await db.collection('customer').where('empresaId','==',company).where('whatsapp','==','5511900000104').get();
  assert.equal(same.size,1);
  const request={customerId:'',newCustomer:{name:'Teste Reserva',whatsapp:'(11) 90000-0190'}};
  const slot=midnight+11*3600000;
  assert.equal((await booking('int-repeat',slot,request)).code,'saved');
  assert.equal((await booking('int-repeat',slot,request)).code,'saved');
  assert.equal((await form('int-repeat-copy','+55 11 90000-0190')).code,'duplicate');
  await assert.rejects(booking('int-invalid',slot+3600000,{customerId:'',newCustomer:{name:'Teste Reserva',whatsapp:'123'}}));
 });
 await t.test('conclusões, retorno e pagamento em cada plano',async()=>{
  const base={environment:'test',paidFrom:time(-5),paidUntil:time(1)};
  const plans=[
    {paidPlan:'pro'}, {paidPlan:'equipe'}, {paidPlan:'pro',courtesyUntil:time(1)},
    {paidPlan:'equipe',nextPaidFrom:time(1),nextPaidUntil:time(31),nextPaidPlan:'pro'},
    {paidPlan:'equipe',paidUntil:time(-1),nextPaidFrom:time(-1),nextPaidUntil:time(29),nextPaidPlan:'pro'},
    {paidPlan:'pro',subscriptionStatus:'cancelled'}, {paidPlan:'pro',paidUntil:time(-1)}];
  plans.push(null, {environment: null}, {paidPlan:'pro', nextPaidPlan:'invalid', nextPaidFrom:time(-1), nextPaidUntil:time(1)});
  for (const [i,period] of plans.entries()) {
   const access=period?{...base,...period}:null;
   if (access?.environment === null) delete access.environment;
   if (access) await doc('mercadoPagoTestAccess/'+company).set(access);
   else await doc('mercadoPagoTestAccess/'+company).delete();
   const paid=effectivePlan(access,now)!=='gratuito';
   for(const include of [false,true]){
    const id='int-outcome-'+i+'-'+include, customerId='customer-'+id, servicoId=include?'integrity-service':'int-no-return';
    const path='appointment/'+id, control=company+'~'+customerId+'~'+servicoId;
    await doc(path).set({empresaId:company,ownerId:company,customerId,customer:'Teste',servicoId,profissionalId:company,profissionalNome:'Teste',status:'Marcado',total:10,start:time(-1),rowKey:id});
    const updates=[write(path,{status:'Concluído',...(include?{paymentDate:time(0)}:{})})];
    if (include&&paid) {
      await commit(updates,403);
      updates.push(write('smartReturn/'+control,{returnId:control,empresaId:company,customerId,customerName:'Teste',
        servicoId,serviceName:'Teste',lastAppointmentId:id,lastStart:time(-1),professionalId:company,professionalName:'Teste',
        serviceGeneration:0,dueAt:time(14),nextProcessAt:time(14),contactedAt:null,snoozeUntil:null,pauseCycleId:null,state:'scheduled'},null));
    }
    await commit(updates);
    if (!include) await commit([write(path,{paymentDate:time(0)})]);
    assert.equal((await doc('smartReturn/'+control).get()).exists,include&&paid);
    assert.equal((await doc(path).get()).get('paymentDate').toMillis(),now);
   }
  }
 });
});
