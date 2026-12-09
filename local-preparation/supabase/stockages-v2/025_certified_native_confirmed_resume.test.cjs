// Run only on a NEW, empty, socket-only disposable PostgreSQL cluster.
const { Client }=require('pg'), fs=require('node:fs'), assert=require('node:assert/strict');
const file=n=>fs.readFileSync(__dirname+'/'+n+'.sql','utf8');
const sock=process.argv[2]; assert.match(sock,/^\/private\/tmp\/eeb-native-audit\.[a-zA-Z0-9]+\/sock$/);
const connect=async(database)=>{const c=new Client({host:sock,port:54713,user:'localfixture',database});await c.connect();return c};
const cases=[
 ['c0122bfa-141d-4c53-8b57-329a3d623932','ed9b52e2-6ece-43bf-828b-f5d4ee8e9216','OT21726',7,70,'b4af7abf-4441-422e-aec0-83390fd61053','1dd0ce44-6aa3-471c-a2a2-8d82af5fa981',2],
 ['5d35cb98-9318-40fb-ac5d-131d664e9abd','7b03ef54-bdf2-44cc-ad5a-ffbf6dbc2dbd','OT06626',5,50,'dce7649c-f905-436e-80f1-747f62b14d12','f5ed7d3a-9a68-4929-a79b-a57f8018d40d',4]
];
async function main(){
 const db='fixture_'+Date.now();const admin=await connect('postgres');
 try{assert.equal((await admin.query('select inet_server_addr() is null as local')).rows[0].local,true);await admin.query('create database '+db);}finally{await admin.end();}
 const c=await connect(db),b=await connect(db);try{
 assert.equal((await c.query("select inet_server_addr() is null and to_regclass('public.cash_events') is null as empty")).rows[0].empty,true);
 let fixture=file('024_native_pending_null_parcel_resume.fixture');
 await c.query(fixture);await c.query(file('024_production_cash_function.fixture'));await c.query(file('024_native_pending_null_parcel_resume'));
 await c.query(file('024_native_pending_null_parcel_resume.integration.test'));
 const ordinary=file('009_paid_exit_forwarding_orchestration').match(/create or replace function public\.finalize_paid_destination_orchestration\([\s\S]*?end \$\$;/)[0]
 .replace('where tracking_code=v_row.tracking_code for update','where agency=v_row.agency and tracking_code=v_row.tracking_code and forwarding_id is null for update')
 .replace('where tracking_code=v_row.tracking_code and version=v_parcel.version','where agency=v_row.agency and tracking_code=v_row.tracking_code and version=v_parcel.version');
 await c.query(ordinary);await c.query(file('025_certified_native_confirmed_resume'));
 await c.query('create unique index fixture_one_delivered_event on stockage_parcels(delivered_event_id)');
 const arr='322503ab-1619-4e23-a5eb-893858c286e1', resumer='00000000-0000-4000-8000-000000000004', time='2026-11-02T09:39:24.000Z';
 for(const [id,native,code,kg,amount,other,fwd,otherKg] of cases){
 // Synthetic actors, canonical receipt, balances and timestamps. No P1 writer.
 const receipt={codeColis:code,destinationCode:'LSHI',statutPaiement:'SOLDE',montantPaye:amount,nouveauSolde:0,nouveauTotalPaye:amount,datePaiement:time};
 const checkpoint={...receipt,originalMarker:'unchanged',datePaiement:'fixture-original-time'};
 const seed=async()=>{
 const seedFn=fixture.slice(fixture.indexOf('create function public.seed_legacy_resume')).replace('create function','create or replace function')
 .replaceAll(',9,',','+kg+',').replace("'weightKg',9","'weightKg',"+kg).replace('99,99,false,null',amount+','+amount+',false,null');
 await c.query(seedFn);await c.query("select seed_legacy_resume('LSHI',$1,$2,$3,$4)",[code,id,native,arr]);
 await c.query("update stockage_payment_orchestrations set payment_created=true,payment_response=$1",[checkpoint]);
 await c.query("insert into stockage_forwardings values($1,$2,'LSHI')",[fwd,code]);
 await c.query("insert into stockage_parcels select $1::uuid,agency,tracking_code,$2::uuid,$3,delivery_status,weight_source,'forwarding:'||($2::uuid)::text,null,null,null,version,updated_at from stockage_parcels where parcel_id=$4",[other,fwd,otherKg,native]);
 await c.query('update stockage_accounts set current_parcel_count=2,current_weight_kg=$1',[kg+otherKg]);};
 const run=(conn,target=native,r=receipt,author='Agent historique')=>conn.query("select finalize_certified_native_confirmed_resume($1,repeat('b',64),$2,$3,'2026-11-02',$4,'ESPECES','',$5,$6,$7)",[id,target,arr,time,r,resumer,author]);
 const snapshot=async()=> (await c.query("select (select count(*)::int from cash_events) cash,(select count(*)::int from stockage_events where parcel_count_delta=-1) exits,(select state from stockage_payment_orchestrations) state,(select current_parcel_count::int from stockage_accounts) stock")).rows[0];
 const zero={cash:0,exits:0,state:'PENDING',stock:2};
 await seed();
 await assert.rejects(run(c,native,receipt,'Autre auteur'),/UNAUTHORIZED_CASE/);
 await assert.rejects(run(c,other),/UNAUTHORIZED_CASE/);await assert.rejects(run(c,native,{...receipt,montantPaye:1}),/CONTRADICTORY/);
 await c.query("select set_config('test.fail_exit','true',false)");await assert.rejects(run(c),/SYNTHETIC_EXIT_FAILURE/);await c.query("select set_config('test.fail_exit','false',false)");
 assert.deepEqual(await snapshot(),zero);
 const sibling=async()=>(await c.query('select * from stockage_parcels where parcel_id=$1',[other])).rows[0];const before=await sibling();
 await c.query('begin');await run(c);
 const second=assert.rejects(run(b),/NOT_PENDING_UNTOUCHED/);
 const until=Date.now()+4000;let blocked=false;while(!blocked && Date.now()<until){blocked=(await c.query('select pg_backend_pid()=any(pg_blocking_pids($1)) as blocked',[b.processID])).rows[0].blocked;}assert.ok(blocked,'second connection must be waiting for first');
 await c.query('commit');await second;await assert.rejects(run(c),/NOT_PENDING_UNTOUCHED/);
 assert.deepEqual(await snapshot(),{cash:1,exits:1,state:'COMPLETED',stock:1});assert.deepEqual(await sibling(),before);
 const {rows:[x]}=await c.query("select c.amount::int amount,c.currency,c.source_request_id,c.occurred_at,c.actor_name_snapshot,o.resumed_by,o.resumed_at,o.payment_response,o.resumed_parcel_id,o.parcel_id,p.delivery_status,e.weight_kg_delta::int delta,e.metadata->>'parcelId' target,a.current_weight_kg::int remaining from stockage_payment_orchestrations o join cash_events c on c.event_id=o.cash_event_id join stockage_events e on e.event_id=o.stockage_event_id join stockage_parcels p on p.delivered_event_id=e.event_id join stockage_accounts a on a.agency=o.agency");
 assert.deepEqual([x.amount,x.currency,x.source_request_id,x.occurred_at.toISOString(),x.actor_name_snapshot,x.resumed_by,!!x.resumed_at,x.payment_response,x.resumed_parcel_id,x.parcel_id,x.delivery_status,x.delta,x.target,x.remaining],[amount,'USD',id,time,'Agent historique',resumer,true,checkpoint,native,null,'DELIVERED',-kg,native,otherKg]);
 // Exercise ordinary SQL too, with unrelated synthetic request and the same homonyms.
 await seed();await assert.rejects(c.query("select finalize_paid_destination_orchestration($1,repeat('b',64),current_date,'ESPECES','','')",[id]),/CERTIFIED_EXPLICIT_RESUME_REQUIRED/);
 await c.query("update stockage_payment_orchestrations set request_id='00000000-0000-4000-8000-000000000099'");
 await c.query("select finalize_paid_destination_orchestration('00000000-0000-4000-8000-000000000099',repeat('b',64),current_date,'ESPECES','','')");
 assert.equal((await sibling()).delivery_status,'AVAILABLE');assert.deepEqual(await snapshot(),{cash:1,exits:1,state:'COMPLETED',stock:1});
 console.log(code+': conflicts, rollback, concurrent lock, repeat, canonical credit and exact exit, ordinary finalizer PASS');}
 }finally{await b.end();await c.end();}
}
main().catch(e=>{console.error(e.message);process.exitCode=1});
