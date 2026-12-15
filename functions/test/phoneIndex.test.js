const {test,after}=require('node:test');
const assert=require('node:assert/strict');
const admin=require('firebase-admin');
const {review}=require('../../tools/phone-index');
const {customerOperation,phoneRef}=require('../customers');
if(!/^127\.0\.0\.1:\d+$/.test(process.env.FIRESTORE_EMULATOR_HOST||''))throw Error('Local emulator only');
const app=admin.initializeApp({projectId:'demo-phone-index'},'isolated');
const db=app.firestore();
after(()=>app.delete());
const salon=id=>db.doc('empresa/'+id);
const client=id=>db.doc('customer/'+id);
const phone='5511900000011';

test('Índice de seis telefones, três vazios, duas empresas e uma ficha sem empresa',async()=>{
  const batch=db.batch();
  for(const uid of ['a','b'])batch.create(salon(uid),{proprietariaUid:uid});
  for(let i=0;i<6;i++){
    const uid=i<3?'a':'b';
    batch.create(client('c'+i),{empresaId:uid,ownerId:uid,rowKey:'c'+i,
      whatsapp:i===3?phone:String(Number(phone)+i),name:'Teste',history:['preservar']});
  }
  batch.create(client('empty'),{ownerId:'old'});
  batch.create(client('blank'),{empresaId:'a',whatsapp:''});
  batch.create(client('null'),{empresaId:'b',whatsapp:null});
  await batch.commit();
  const before=await db.collection('customer').get();
  const audit=await review(db);
  assert.deepEqual(audit.stats,{total:9,blank:3,invalid:0,unsafe:0,duplicateGroups:0,conflicts:0,normalize:0,create:6,correct:0});
  assert.equal((await review(db,audit.revision)).writes,6);
  assert.equal((await review(db,audit.revision)).writes,0);
  const after=await db.collection('customer').get();
  assert.deepEqual(before.docs.map(d=>d.updateTime),after.docs.map(d=>d.updateTime));
  for(const [uid,id] of [['a','c0'],['b','c3']]){
    assert.equal((await phoneRef(salon(uid),phone).get()).get('customerId'),id);
  }
});

test('Operações pontuais sem consulta de coleção e sem regravar chave inalterada',async()=>{
  const op=async(data,r,w,d=0)=>{
    const counts=[0,0,0];
    const proxy={collection:k=>db.collection(k),runTransaction:cb=>db.runTransaction(tx=>cb({
      get:ref=>{assert.ok(ref.path && ref.id && ref.parent && ref.path.split('/').length%2===0);counts[0]++;return tx.get(ref);},
      ...Object.fromEntries(['create','set','update','delete'].map(m=>[m,(...args)=>{counts[m==='delete'?2:1]++;return tx[m](...args);}]))
    }))};
    const result=await customerOperation(proxy,'a',data);
    assert.deepEqual(counts,[r,w,d]);return result;
  };
  assert.equal((await op({operation:'findCustomer',whatsapp:phone},3,0)).customerId,'c0');
  const form={operation:'saveCustomer',name:'Teste',cpf:'',address:'',documentId:'new',whatsapp:'(11) 90000-0021',edit:false};
  assert.equal((await op({...form,operation:'findCustomer'},2,0)).code,'not-found');
  await op(form,3,2);
  assert.equal((await client('new').get()).get('whatsapp'),'5511900000021');
  await op({...form,edit:true},3,1);
  await op({...form,edit:true,whatsapp:'+55 11 90000-0022'},4,2,1);
  assert.equal((await client('new').get()).get('whatsapp'),'5511900000022');
  await op({...form,edit:true,whatsapp:''},3,1,1);
});

test('Conflito de chave, vínculo inconsistente e número inválido impedem escrita',async()=>{
  const lock=phoneRef(salon('a'),phone);
  await lock.set({customerId:'c3'});
  await client('bad').set({empresaId:'a',whatsapp:'123'});
  await client('foreign').set({empresaId:'a',ownerId:'b',whatsapp:'11900000024'});
  const check=await review(db);
  assert.equal(check.stats.invalid,1);assert.equal(check.stats.unsafe,1);assert.equal(check.stats.conflicts,1);
  await assert.rejects(review(db,check.revision));
  await assert.rejects(customerOperation(db,'a',{operation:'findCustomer',whatsapp:phone}));
  assert.equal((await lock.get()).get('customerId'),'c3');
});
