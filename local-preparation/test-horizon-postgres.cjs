const {PGlite}=require('@electric-sql/pglite'), assert=require('node:assert/strict'), fs=require('node:fs');
const sql=name=>fs.readFileSync(__dirname+'/supabase/bilan/'+name+'.sql','utf8');
(async()=>{
 const db=new PGlite(); try {
 await db.exec("CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role;");
 await db.exec(sql('024_bilan_origin_months'));
 await db.exec(sql('025_bilan_origin_months_multi_year'));
 const plan=sql('horizon-2030-preflight-and-create');
 const actor='00000000-0000-4000-8000-000000000001';
 await db.exec("SET eeb.reviewed_admin_id='"+actor+"'");
 // The original migration seeds JN for January; the newer convention is JA.
 // Preserve this conflict, including its UUID, in the rejection fixture.
 const snap=()=>db.query("SELECT * FROM bilan_origin_months ORDER BY year,month").then(x=>x.rows);
 const before=await snap();
 await assert.rejects(db.exec(plan),/Identité existante/);await db.exec('ROLLBACK');assert.deepEqual(await snap(),before);
 // New isolated fixture (not an example of repairing a live registry).
 await db.exec('TRUNCATE bilan_origin_month_audit,bilan_origin_months');
 await db.exec("INSERT INTO bilan_origin_months(prefix,year,month,label) VALUES ('JA',2027,1,'Janvier 2027'),('FE',2027,2,'Février 2027')");
 const retained=await snap();
 await db.exec(plan); const first=await snap();assert.equal(first.length,48);
 assert.deepEqual(first.slice(0,2),retained);
 await db.exec(plan);assert.deepEqual(await snap(),first);
 assert.equal((await db.query('SELECT count(*)::int n FROM bilan_origin_month_audit')).rows[0].n,48);
 console.log('PostgreSQL isolé : conflit refusé sans changement ; 2 identités conservées, 46 créations auditées ; deuxième passage sans effet.');
 } finally {await db.close();}
})().catch(e=>{console.error(e.message);process.exitCode=1});
