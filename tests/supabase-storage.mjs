import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';

const root=path.resolve(new URL('..',import.meta.url).pathname);
const server=await fs.readFile(path.join(root,'server.mjs'),'utf8');
const rows=new Map();
let requests=[];
let failPrimaryRead=false;
let revokeOnCas=null;
let attendanceOnCas=null;

function send(res,status,body){res.statusCode=status;res.setHeader('content-type','application/json');res.end(body===null?'':JSON.stringify(body))}
async function readJson(req){let raw='';for await(const chunk of req)raw+=chunk;return raw?JSON.parse(raw):null}

const supa=http.createServer(async(req,res)=>{
  try{
    requests.push({method:req.method,url:req.url});
    assert.equal(req.headers.apikey,'test-secret-key');
    const u=new URL(req.url,'http://127.0.0.1');
    assert.equal(u.pathname,'/rest/v1/calasorga_state');
    const idFilter=u.searchParams.get('id')||'';
    const id=idFilter.startsWith('eq.')?idFilter.slice(3):'';
    const versionFilter=u.searchParams.get('version')||'';
    const expected=versionFilter.startsWith('eq.')?Number(versionFilter.slice(3)):null;
    if(req.method==='GET'){
      if (failPrimaryRead && id === 'main') return send(res,503,{message:'temporary Supabase outage'});
      const row=rows.get(id);
      return send(res,200,row?[{version:row.version,state:row.state,id}]:[]);
    }
    if(req.method==='POST'){
      const body=await readJson(req);
      const onConflict=u.searchParams.get('on_conflict');
      if(rows.has(body.id)&&!onConflict)return send(res,409,{message:'duplicate key'});
      rows.set(body.id,{version:Number(body.version),state:body.state,updated_at:body.updated_at});
      const prefer=String(req.headers.prefer||'');
      return send(res,prefer.includes('return=minimal')?204:201,prefer.includes('return=minimal')?null:[{version:Number(body.version)}]);
    }
    if(req.method==='PATCH'){
      const body=await readJson(req);
      const row=rows.get(id);
      if(!row||row.version!==expected)return send(res,200,[]);
      if(id==='main' && revokeOnCas){
        const memberId=revokeOnCas; revokeOnCas=null;
        const state=structuredClone(row.state);
        state.members.find(m=>m.id===memberId).adminPrivilege=false;
        for(const rec of state.sessions)if(rec.kind==='admin'&&rec.sourceMemberId===memberId)rec.active=false;
        rows.set(id,{...row,version:row.version+1,state});
        return send(res,200,[]);
      }
      if(id==='main' && attendanceOnCas){
        const {date,memberId}=attendanceOnCas; attendanceOnCas=null;
        const state=structuredClone(row.state);
        state.attendance[date]=[...new Set([...(state.attendance[date]||[]),memberId])];
        rows.set(id,{...row,version:row.version+1,state});
        return send(res,200,[]);
      }
      rows.set(id,{version:Number(body.version),state:body.state,updated_at:body.updated_at});
      return send(res,200,[{version:Number(body.version)}]);
    }
    send(res,405,{message:'method'});
  }catch(err){send(res,500,{message:err.message})}
});

await new Promise((resolve,reject)=>{supa.once('error',reject);supa.listen(0,'127.0.0.1',resolve)});
const supaPort=supa.address().port;
const supaUrl=`http://127.0.0.1:${supaPort}`;
const appPort=46000+Math.floor(Math.random()*3000);
const tmp=await fs.mkdtemp(path.join(os.tmpdir(),'calasorga-supabase-test-'));

function spawnApp(port){
  return spawn(process.execPath,['server.mjs'],{
    cwd:root,
    env:{
      ...process.env,
      NODE_ENV:'test',
      DEMO_MODE:'1',
      ADMIN_CODE:'Ab#123',
      MEMBER_SHORT_SECRET:'test-member-short-secret-0123456789-abcdef',
      CALASORGA_STORAGE:'supabase',
      SUPABASE_URL:supaUrl,
      SUPABASE_SECRET_KEY:'test-secret-key',
      SUPABASE_ALLOW_EMPTY_INIT:'1',
      STORAGE_REFRESH_TTL_MS:'60000',
      GMAIL_USER:'', GMAIL_APP_PASSWORD:'',
      DATA_FILE:path.join(tmp,'unused.json'),
      PORT:String(port),
      LISTEN_HOST:'127.0.0.1',
      RELAXED_FSYNC:'1'
    },
    stdio:['ignore','pipe','pipe']
  });
}
async function waitReady(port,child){
  let err='';child.stderr.on('data',d=>err+=d);
  for(let i=0;i<100;i++){
    try{const r=await fetch(`http://127.0.0.1:${port}/healthz`);if(r.ok)return await r.json()}catch{}
    await new Promise(r=>setTimeout(r,40));
  }
  throw new Error(`app not ready: ${err}`);
}
function cookiesFrom(res){const list=typeof res.headers.getSetCookie==='function'?res.headers.getSetCookie():[res.headers.get('set-cookie')].filter(Boolean);return Object.fromEntries(list.map(x=>x.split(';',1)[0].split(/=(.*)/s).slice(0,2)))}
function cookieHeader(jar){return Object.entries(jar).map(([k,v])=>`${k}=${v}`).join('; ')}
async function api(port,pathname,{method='GET',body,cookies={},csrf}={}){const origin=`http://127.0.0.1:${port}`;const headers={Origin:origin};if(Object.keys(cookies).length)headers.Cookie=cookieHeader(cookies);if(body!==undefined)headers['Content-Type']='application/json';if(csrf)headers['X-CSRF-Token']=csrf;const r=await fetch(origin+pathname,{method,headers,body:body===undefined?undefined:JSON.stringify(body)});let j={};try{j=await r.json()}catch{}return{r,j,set:cookiesFrom(r)}}

let child=spawnApp(appPort);
try{
  const health=await waitReady(appPort,child);
  assert.equal(health.storage,'supabase-postgres');
  assert.equal(health.appVersion,'0.15.47.5-stabilized');
  assert.ok(rows.has('main'),'main row must be created');
  assert.ok(rows.has('main.good'),'good snapshot must be created');
  const initialVersion=rows.get('main').version;

  const login=await api(appPort,'/api/session/admin',{method:'POST',body:{code:'Ab#123'}});
  assert.equal(login.r.status,200,JSON.stringify(login.j));
  const cookies=login.set; const csrf=decodeURIComponent(cookies.club_admin_csrf);
  const created=await api(appPort,'/api/admin/members',{method:'POST',body:{name:'Supabase Test',email:'supabase@example.invalid'},cookies,csrf});
  assert.equal(created.r.status,201,JSON.stringify(created.j));
  assert.ok(rows.get('main').version>initialVersion,'mutation must CAS-update version');
  assert.ok(rows.get('main').state.members.some(m=>m.displayName==='Supabase Test'));

  child.kill('SIGTERM'); await new Promise(r=>setTimeout(r,100));
  requests=[];
  child=spawnApp(appPort+1);
  const health2=await waitReady(appPort+1,child);
  assert.equal(health2.storage,'supabase-postgres');
  assert.ok(requests.some(x=>x.method==='GET'&&x.url.includes('id=eq.main')),'restart must read main from Supabase');

  // V15.47.4 : un appel sync anonyme est rejeté avant toute lecture Supabase.
  const beforeAnonymousSync=requests.length;
  const anonymousSync=await api(appPort+1,'/api/sync?view=admin&since=');
  assert.equal(anonymousSync.r.status,401,JSON.stringify(anonymousSync.j));
  assert.equal(requests.length,beforeAnonymousSync,'anonymous sync must not touch Supabase');

  const login2=await api(appPort+1,'/api/session/admin',{method:'POST',body:{code:'Ab#123'}});
  const snap=await api(appPort+1,'/api/admin',{cookies:login2.set});
  assert.ok(snap.j.membersAdmin.some(m=>m.name==='Supabase Test'),'state must persist across restart');

  // V15.47.4 : vraie synchro entre deux instances partageant le même Supabase.
  const peerPort=appPort+2;
  let peer=spawnApp(peerPort);
  try{
    await waitReady(peerPort,peer);
    const memberLogin=await api(peerPort,'/api/session/member-short',{method:'POST',body:{shortToken:created.j.shortToken}});
    assert.equal(memberLogin.r.status,200,JSON.stringify(memberLogin.j));
    const memberCookies=memberLogin.set;
    const before=await api(peerPort,'/api/me',{cookies:memberCookies});
    assert.equal(before.r.status,200,JSON.stringify(before.j));
    assert.ok(before.j.syncVersion,'member snapshot must expose syncVersion');
    const since=before.j.syncVersion;

    const fmt=new Intl.DateTimeFormat('en-CA',{timeZone:'Europe/Paris',year:'numeric',month:'2-digit',day:'2-digit'});
    const parts=fmt.formatToParts(new Date());
    const get=t=>parts.find(x=>x.type===t)?.value;
    let d=new Date(`${get('year')}-${get('month')}-${get('day')}T00:00:00Z`);
    while(![1,2,4].includes(d.getUTCDay()) || rows.get('main').state.scheduleExceptions?.[d.toISOString().slice(0,10)]?.isOpen===false)d=new Date(d.getTime()+86400000);
    const date=d.toISOString().slice(0,10);

    const csrf2=decodeURIComponent(login2.set.club_admin_csrf);
    const changed=await api(appPort+1,'/api/admin/assignment',{
      method:'POST',
      body:{memberId:created.j.member.id,date,role:'accueil',present:true},
      cookies:login2.set,
      csrf:csrf2
    });
    assert.equal(changed.r.status,200,JSON.stringify(changed.j));

    await new Promise(r=>setTimeout(r,850));
    requests=[];
    const synced=await api(peerPort,`/api/sync?view=member&since=${encodeURIComponent(since)}`,{cookies:memberCookies});
    assert.equal(synced.r.status,200,JSON.stringify(synced.j));
    assert.equal(synced.j.changed,true,JSON.stringify(synced.j));
    assert.ok(synced.j.snapshot?.assignments?.[date]?.accueil?.includes(created.j.member.id),'peer snapshot must contain remote role update');

    const current=synced.j.version;
    requests=[];
    const noChange1=await api(peerPort,`/api/sync?view=member&since=${encodeURIComponent(current)}`,{cookies:memberCookies});
    const noChange2=await api(peerPort,`/api/sync?view=member&since=${encodeURIComponent(current)}`,{cookies:memberCookies});
    assert.equal(noChange1.r.status,200);
    assert.equal(noChange2.r.status,200);
    assert.equal(noChange1.j.changed,false);
    assert.equal(noChange2.j.changed,false);
    const versionReads=requests.filter(x=>x.method==='GET'&&x.url.includes('select=version')).length;
    assert.equal(versionReads,2,`protected sync must recheck current authorization for each request, got ${versionReads}`);
    // Revocation cross-instance must be effective before the 60 s cache TTL.
    const memberId=created.j.member.id;
    const setPrivilege=enabled=>api(appPort+1,`/api/admin/members/${memberId}`,{method:'POST',body:{adminPrivilege:enabled},cookies:login2.set,csrf:csrf2});
    const switchAdmin=()=>api(peerPort,'/api/session/admin-from-member',{method:'POST',body:{},cookies:memberCookies,csrf:decodeURIComponent(memberCookies.club_member_csrf)});
    assert.equal((await setPrivilege(true)).r.status,200);
    let promoted=await switchAdmin();
    assert.equal(promoted.r.status,200,JSON.stringify(promoted.j));
    let adminJar=promoted.set;
    assert.equal((await api(peerPort,'/api/admin',{cookies:adminJar})).r.status,200);
    assert.equal((await setPrivilege(false)).r.status,200);
    assert.equal((await api(peerPort,'/api/admin',{cookies:adminJar})).r.status,401);
    assert.equal((await api(peerPort,'/api/sync?view=admin&since='+encodeURIComponent(current),{cookies:adminJar})).r.status,401);
    assert.equal((await api(peerPort,'/api/me',{cookies:memberCookies})).r.status,200,'ordinary member session remains valid');
    assert.equal((await switchAdmin()).r.status,403);
    assert.equal((await setPrivilege(true)).r.status,200);
    promoted=await switchAdmin();assert.equal(promoted.r.status,200);adminJar=promoted.set;
    failPrimaryRead=true;
    try{assert.equal((await api(peerPort,'/api/admin',{cookies:adminJar})).r.status,503,'remote outage must fail closed');}
    finally{failPrimaryRead=false;}
    // Inject a rival admin revocation during CAS. The retried operation must not
    // be replayed as a now-revoked principal even though original route auth passed.
    const beforeSettings=structuredClone(rows.get('main').state.settings);
    revokeOnCas=memberId;
    const denied=await api(peerPort,'/api/admin/settings',{method:'POST',body:{minRequired:2},cookies:adminJar,csrf:decodeURIComponent(adminJar.club_admin_csrf)});
    assert.equal(denied.r.status,401,JSON.stringify(denied.j));
    assert.deepEqual(rows.get('main').state.settings,beforeSettings);
    assert.equal(revokeOnCas,null,'fixture actually injected CAS revocation');
    console.log('Revocation freshness / CAS reauthorization / fail-closed tests: PASS');

    // Planning UI's absolute cell payload must carry its original cell contents.
    const adminWrite=(path,body)=>api(appPort+1,path,{method:'POST',body,cookies:login2.set,csrf:csrf2});
    const memberWrite=(path,body)=>api(peerPort,path,{method:'POST',body,cookies:memberCookies,csrf:decodeURIComponent(memberCookies.club_member_csrf)});
    assert.equal((await adminWrite('/api/admin/assignment',{memberId,date,role:'accueil',present:false})).r.status,200);
    const rivalId=rows.get('main').state.members.find(m=>m.active&&m.id!==memberId).id;
    const batch=cells=>adminWrite('/api/admin/planning-batch',{cells});
    const presentCell=(ids,expected)=>({date,role:'present',memberIds:ids,...(expected===undefined?{}:{expectedMemberIds:expected})});
    assert.equal((await memberWrite('/api/me/attendance',{date})).r.status,200);
    const beforeStale=structuredClone(rows.get('main'));
    assert.equal((await batch([presentCell([rivalId],[])])).r.status,409,'stale absolute cell must not erase a member');
    assert.deepEqual(rows.get('main'),beforeStale);
    assert.equal((await batch([presentCell([rivalId])])).r.status,409,'old client must refresh before mutating');
    assert.deepEqual(rows.get('main'),beforeStale);
    assert.equal((await batch([presentCell([rivalId,memberId],[memberId])])).r.status,200);
    assert.deepEqual(new Set(rows.get('main').state.attendance[date]),new Set([rivalId,memberId]));
    assert.equal((await batch([presentCell([], [memberId,rivalId])])).r.status,200,'precondition set comparison is order-independent');
    attendanceOnCas={date,memberId};
    const beforeCas=rows.get('main').version;
    assert.equal((await batch([{date,role:'tpe',memberIds:[rivalId],expectedMemberIds:[]},presentCell([],[])])).r.status,409,'CAS retry must check the original cell values again');
    assert.equal(attendanceOnCas,null);
    assert.equal(rows.get('main').version,beforeCas+1,'only rival update persisted');
    assert.deepEqual(rows.get('main').state.attendance[date],[memberId]);
    assert.deepEqual(rows.get('main').state.roleAssignments[date]?.tpe||[],[],'entire batch is atomic');
    console.log('Planning stale cell / CAS retry / atomicity: PASS');

    // Old backup must not resurrect admin privileges, even when the member link is retained.
    assert.equal((await setPrivilege(true)).r.status,200);
    const privilegedBackup=await api(appPort+1,'/api/admin/backup',{cookies:login2.set});
    assert.equal(privilegedBackup.r.status,200);
    assert.equal((await setPrivilege(false)).r.status,200);
    const restored=await adminWrite('/api/admin/backup/restore',privilegedBackup.j);
    assert.equal(restored.r.status,200,JSON.stringify(restored.j));
    assert.equal(restored.j.reauthenticationRequired,false);
    assert.equal(rows.get('main').state.members.find(m=>m.id===memberId).adminPrivilege,false);
    assert.equal((await api(appPort+1,'/api/admin',{cookies:login2.set})).r.status,200,'direct admin session preserved');
    const memberAgain=await api(peerPort,'/api/session/member-short',{method:'POST',body:{shortToken:created.j.shortToken}});
    assert.equal(memberAgain.r.status,200,'current member link preserved');
    assert.equal((await api(peerPort,'/api/session/admin-from-member',{method:'POST',body:{},cookies:memberAgain.set,csrf:decodeURIComponent(memberAgain.set.club_member_csrf)})).r.status,403);

    // Restore from a member-admin not present in the backup: do not retain its orphan session.
    const oldBackup=await api(appPort+1,'/api/admin/backup',{cookies:login2.set});
    assert.equal(oldBackup.r.status,200);
    const newMember=await adminWrite('/api/admin/members',{name:'Temporary Restore Admin',email:'temporary@example.invalid'});
    assert.equal(newMember.r.status,201);
    const newId=newMember.j.member.id;
    assert.equal((await adminWrite('/api/admin/members/'+newId,{adminPrivilege:true})).r.status,200);
    const newLogin=await api(peerPort,'/api/session/member-short',{method:'POST',body:{shortToken:newMember.j.shortToken}});
    assert.equal(newLogin.r.status,200);
    const newAdmin=await api(peerPort,'/api/session/admin-from-member',{method:'POST',body:{},cookies:newLogin.set,csrf:decodeURIComponent(newLogin.set.club_member_csrf)});
    assert.equal(newAdmin.r.status,200);
    const oldRestore=await api(peerPort,'/api/admin/backup/restore',{method:'POST',body:oldBackup.j,cookies:newAdmin.set,csrf:decodeURIComponent(newAdmin.set.club_admin_csrf)});
    assert.equal(oldRestore.r.status,200,JSON.stringify(oldRestore.j));
    assert.equal(oldRestore.j.reauthenticationRequired,true);
    assert.equal(oldRestore.j.snapshot,undefined,'must not return admin data after access lost');
    assert.equal(oldRestore.set.club_admin,'','admin cookie cleared');
    assert.equal(rows.get('main').state.sessions.length,0);
    assert.ok(!rows.get('main').state.members.some(m=>m.id===newId));
    assert.equal((await api(peerPort,'/api/admin',{cookies:newAdmin.set})).r.status,401);
    const relogin=await api(appPort+1,'/api/session/admin',{method:'POST',body:{code:'Ab#123'}});
    assert.equal(relogin.r.status,200,'restored primary can be read after admin source removed');
    assert.equal((await api(appPort+1,'/api/admin',{cookies:relogin.set})).r.status,200);
    console.log('Restore privilege protection / orphan session / reauthentication: PASS');

  } finally {
    peer.kill('SIGTERM');
    await new Promise(r=>setTimeout(r,80));
  }
  
// A temporary failure reading Supabase main must NOT recover .good or revoke
// the already distributed links. This regression previously destroyed access
// for every member during an otherwise transient outage.
const beforeOutage=structuredClone(rows.get('main'));
assert.ok(beforeOutage.state.memberTokens.some(t=>t.active),'fixture needs active member links');
requests=[];
failPrimaryRead=true;
const failedInstance=spawnApp(appPort+3);
let failedStderr='';
failedInstance.stderr.on('data',d=>failedStderr+=d);
const failedExit=await Promise.race([
  new Promise(resolve=>failedInstance.once('exit',code=>resolve(code))),
  new Promise((_,reject)=>setTimeout(()=>reject(new Error('Startup must fail closed during a Supabase outage')),3000))
]).finally(()=>{failPrimaryRead=false;failedInstance.kill('SIGTERM')});
assert.notEqual(failedExit,0,'outage must not start from a credential-revoking snapshot');
assert.deepEqual(rows.get('main'),beforeOutage,'outage must not mutate the current database row');
assert.ok(!requests.some(x=>['POST','PATCH'].includes(x.method)), 'outage must not write any Supabase snapshot');
assert.match(failedStderr,/récupération automatique désactivée|temporary Supabase outage/);

assert(server.includes("SUPABASE_ALLOW_EMPTY_INIT"), 'Supabase empty-store guard is present');
assert(server.includes("SUPABASE_EMPTY"), 'Supabase empty-store failure code is present');

console.log('Supabase storage tests: PASS');
} finally {
  child?.kill('SIGTERM');
  await new Promise(r=>setTimeout(r,80));
  await fs.rm(tmp,{recursive:true,force:true});
  await new Promise(r=>supa.close(r));
}
