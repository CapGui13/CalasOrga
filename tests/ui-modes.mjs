import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';

const root=path.resolve(new URL('..',import.meta.url).pathname);
const tmp=await fs.mkdtemp(path.join(os.tmpdir(),'calasorga-ui-'));
const chromium=process.env.CHROMIUM_BIN||'/usr/bin/chromium';
try{await fs.access(chromium)}catch{console.log('UI browser tests: SKIP (Chromium not found)');process.exit(0)}
async function sleep(ms){return new Promise(r=>setTimeout(r,ms))}

const [indexRaw,stylesRaw,clientRaw,enhanceRaw]=await Promise.all([
  fs.readFile(path.join(root,'index.html'),'utf8'),
  fs.readFile(path.join(root,'styles.css'),'utf8'),
  fs.readFile(path.join(root,'client.js'),'utf8'),
  fs.readFile(path.join(root,'admin-desktop-enhancements-core.js'),'utf8')
]);
const clientTest=clientRaw.replace(/const LOCAL = .*?;\n/,"const LOCAL = true;\n");
const testHtml=indexRaw
  .replace(/<link rel="stylesheet" href="[^"]+">/,`<style>${stylesRaw}</style>`)
  .replace(/<script src="[^"]+"><\/script>/,`<script>${clientTest.replace(/<\/script/gi,'<\\/script')}</script>`).replace(/<script src="[^"]*admin-desktop-enhancements[^"]*"><\/script>/,`<script>${enhanceRaw.replace(/<\/script/gi,'<\\/script')}</script>`)
  .replace('</head>','<style>#localBanner{display:none!important}</style></head>');

function connectCdp(wsUrl){
  return new Promise((resolve,reject)=>{
    const ws=new WebSocket(wsUrl);let seq=0;const pending=new Map();
    const api={
      send(method,params={},sessionId){return new Promise((res,rej)=>{const id=++seq;pending.set(id,{res,rej});ws.send(JSON.stringify({id,method,params,...(sessionId?{sessionId}:{})}))})},
      close(){ws.close()}
    };
    ws.onopen=()=>resolve(api);ws.onerror=reject;
    ws.onmessage=e=>{const m=JSON.parse(e.data);if(!m.id)return;const p=pending.get(m.id);if(!p)return;pending.delete(m.id);m.error?p.rej(new Error(m.error.message)):p.res(m.result)};
  })
}

async function reserveLoopbackPort(){
  return new Promise((resolve,reject)=>{
    const server=net.createServer();
    server.unref();
    server.once('error',reject);
    server.listen(0,'127.0.0.1',()=>{
      const address=server.address();
      const port=typeof address==='object'&&address?address.port:0;
      server.close(err=>err?reject(err):resolve(port))
    })
  })
}

async function stopChromium(child){
  if(!child||child.exitCode!==null)return;
  try{child.kill('SIGTERM')}catch{}
  await Promise.race([
    new Promise(resolve=>child.once('exit',resolve)),
    sleep(1000)
  ]);
  if(child.exitCode===null){
    try{child.kill('SIGKILL')}catch{}
    await Promise.race([
      new Promise(resolve=>child.once('exit',resolve)),
      sleep(500)
    ])
  }
}

async function launchChromium(){
  const failures=[];
  for(let attempt=1;attempt<=3;attempt++){
    const port=await reserveLoopbackPort();
    const chromeDir=path.join(tmp,`chrome-${attempt}`);
    await fs.mkdir(chromeDir,{recursive:true});
    let chromeErr='';
    const child=spawn(chromium,[
      '--headless=new','--no-sandbox','--disable-gpu','--disable-dev-shm-usage',
      '--no-first-run','--no-default-browser-check','--disable-background-networking',
      '--remote-debugging-address=127.0.0.1',`--remote-debugging-port=${port}`,
      `--user-data-dir=${chromeDir}`,'about:blank'
    ],{stdio:['ignore','ignore','pipe']});
    child.stderr.on('data',d=>{chromeErr+=String(d)});

    const deadline=Date.now()+20000;
    let wsUrl='';
    while(Date.now()<deadline&&child.exitCode===null){
      try{
        const r=await fetch(`http://127.0.0.1:${port}/json/version`,{signal:AbortSignal.timeout(1200)});
        if(r.ok){
          const info=await r.json();
          if(typeof info?.webSocketDebuggerUrl==='string'&&info.webSocketDebuggerUrl){
            wsUrl=info.webSocketDebuggerUrl;
            break
          }
        }
      }catch{}
      await sleep(150)
    }

    if(wsUrl)return {child,wsUrl};
    failures.push(`tentative ${attempt}: code=${child.exitCode ?? 'actif'}\n${chromeErr.slice(-3000)}`);
    await stopChromium(child);
    await fs.rm(chromeDir,{recursive:true,force:true,maxRetries:3,retryDelay:100});
    if(attempt<3)await sleep(300*attempt)
  }
  throw new Error(`Chromium DevTools indisponible après 3 tentatives:\n${failures.join('\n---\n')}`)
}

let chrome=null,cdp=null;
try{
  const launched=await launchChromium();
  chrome=launched.child;
  cdp=await connectCdp(launched.wsUrl);

  async function newPage({mode,width,height,view='admin',seedClosedDate=''}){
    const {targetId}=await cdp.send('Target.createTarget',{url:'about:blank'});
    const {sessionId}=await cdp.send('Target.attachToTarget',{targetId,flatten:true});
    await cdp.send('Runtime.enable',{},sessionId);await cdp.send('Page.enable',{},sessionId);
    await cdp.send('Emulation.setDeviceMetricsOverride',{width,height,deviceScaleFactor:1,mobile:false,screenWidth:width,screenHeight:height},sessionId);
    const tree=await cdp.send('Page.getFrameTree',{},sessionId);
    const pageHtml=seedClosedDate?testHtml.replace('scheduleExceptions:{},settings:{minRequired:1}',`scheduleExceptions:{'${seedClosedDate}':{isOpen:false,retainAssignments:true}},settings:{minRequired:1}`):testHtml;
    await cdp.send('Page.setDocumentContent',{frameId:tree.frameTree.frame.id,html:pageHtml},sessionId);
    await sleep(350);
    async function evalJs(expression){const r=await cdp.send('Runtime.evaluate',{expression,returnByValue:true,awaitPromise:true},sessionId);if(r.exceptionDetails)throw new Error((r.exceptionDetails.exception?.description||r.exceptionDetails.text)+' :: '+expression);return r.result.value}
    await evalJs(`CalasOrgaUiMode.set('${mode}');true`);await sleep(40);
    if(view==='member')await evalJs(`document.querySelector('#chooserGrid .btn:not(.admin-entry)')?.click();true`);
    else await evalJs(`document.querySelector('.admin-entry')?.click();true`);
    await sleep(250);
    return {targetId,sessionId,evalJs,close:()=>cdp.send('Target.closeTarget',{targetId})}
  }

  for(const [mode,width,height] of [['desktop',1440,900],['tablet',800,1100],['mobile',375,667]]){
    const page=await newPage({mode,width,height});
    const parts=new Intl.DateTimeFormat('en-CA',{timeZone:'Europe/Paris',year:'numeric',month:'2-digit',day:'2-digit'}).formatToParts(new Date());
    const part=key=>parts.find(p=>p.type===key).value,today=part('year')+'-'+part('month')+'-'+part('day');
    const date=await page.evalJs(`Array.from(document.querySelectorAll('#adminScheduleBody tr:not(.planning-closed) td[data-date]')).find(td=>td.dataset.date>='${today}'&&[1,2,4].includes(new Date(td.dataset.date+'T12:00:00Z').getUTCDay()))?.dataset.date`);
    assert.ok(date,mode+' future ordinary club date required');
    await page.evalJs(`document.querySelector('[data-admin-page="closures"]').click()`);await sleep(350);
    assert.equal(await page.evalJs(`document.querySelector('[data-admin-view="closures"]').classList.contains('hidden')`),false);
    assert.equal(await page.evalJs(`document.querySelector('.closure-intro,#bulkNote,#pastExceptionList,#openingForm,#openingList')===null`),true);
    const pickerMode=await page.evalJs(`({native:getComputedStyle(document.querySelector('#bulkFrom')).display,custom:getComputedStyle(document.querySelector('#bulkFromTrigger')).display})`);
    assert.equal(pickerMode.native==='none',mode==='desktop');assert.equal(pickerMode.custom!=='none',mode==='desktop');
    if(mode==='desktop'){
      await page.evalJs(`document.querySelector('#bulkFromTrigger').click()`);
      assert.equal(await page.evalJs(`document.querySelectorAll('#bulkFromPicker .closure-picker-day').length`),42);
      assert.equal(await page.evalJs(`document.querySelector('#bulkFromTrigger').getAttribute('aria-expanded')`),'true');
      const month=await page.evalJs(`document.querySelector('#bulkFromPicker strong').textContent`);
      await page.evalJs(`document.querySelector('#bulkFromPicker .closure-picker-nav:last-child').click()`);
      assert.notEqual(await page.evalJs(`document.querySelector('#bulkFromPicker strong').textContent`),month);
      await page.evalJs(`document.querySelector('#bulkFromPicker .closure-picker-nav:first-child').click()`);
      assert.equal(await page.evalJs(`document.querySelector('#bulkFromPicker strong').textContent`),month);
      await page.evalJs(`document.activeElement.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}))`);
      assert.equal(await page.evalJs(`document.querySelector('#bulkFromPicker').classList.contains('hidden')`),true);
      await page.evalJs(`document.querySelector('#bulkFrom').value='${date}';document.querySelector('#bulkFrom').dispatchEvent(new Event('change'));document.querySelector('#bulkFromTrigger').click();document.querySelector('#bulkFromPicker [data-date="${date}"]').click()`);
      assert.equal(await page.evalJs(`document.querySelector('#bulkFrom').value`),date);
      await page.evalJs(`document.querySelector('#bulkToTrigger').click()`);
      assert.equal(await page.evalJs(`Array.from(document.querySelectorAll('#bulkToPicker .closure-picker-day')).filter(b=>b.dataset.date<'${date}').every(b=>b.disabled)`),true);
      await page.evalJs(`document.querySelector('#bulkToPicker [data-date="${date}"]').click()`);
    }else await page.evalJs(`document.querySelector('#bulkFrom').value='${date}';document.querySelector('#bulkTo').value='${date}'`);
    await page.evalJs(`document.querySelector('#bulkExceptionForm').requestSubmit()`);await sleep(100);
    assert.equal(await page.evalJs(`document.querySelector('#exceptionList .closure-list-item')!==null`),true);
    await page.evalJs(`document.querySelector('#exceptionList .closure-list-item button').click()`);
    assert.equal(await page.evalJs(`document.querySelector('#closureFormTitle').textContent`),'Modifier la fermeture');
    await page.evalJs(`document.querySelector('#bulkExceptionForm').requestSubmit()`);await sleep(100);
    assert.equal(await page.evalJs(`document.querySelector('#exceptionList .closure-list-item strong').textContent`),new Intl.DateTimeFormat('fr-FR',{day:'numeric',month:'long',year:'numeric',timeZone:'UTC'}).format(new Date(date+'T12:00:00Z')));
    assert.equal(await page.evalJs(`document.querySelector('#closureFutureCount').textContent`),'1');
    await page.evalJs(`document.querySelector('[data-admin-page="calendar"]').click()`);await sleep(350);
    const result=await page.evalJs(`(()=>{const row=document.querySelector('#adminScheduleBody .planning-closed'), card=document.querySelector('#adminScheduleMobile .planning-closed');return {cols:row?.cells.length,span:row?.cells[1]?.colSpan,label:row?.cells[1]?.textContent,roles:card?.querySelectorAll('button').length,grey:row&&getComputedStyle(row.cells[1]).backgroundColor,cardGrey:card&&getComputedStyle(card).backgroundColor}})()`);
    assert.deepEqual(result,{cols:2,span:5,label:'Fermé',roles:0,grey:'rgb(232, 233, 234)',cardGrey:'rgb(232, 233, 234)'},mode+' closed day must merge roles');
    await page.evalJs(`document.querySelector('[data-admin-page="closures"]').click()`);await sleep(350);
    await page.evalJs(`document.querySelector('#exceptionList .closure-list-item button:last-child').click()`);await sleep(50);
    await page.evalJs(`document.querySelector('#confirmAccept').click()`);await sleep(100);
    assert.equal(await page.evalJs(`document.querySelector('#exceptionList .closure-list-item')===null`),true);
    assert.equal(await page.evalJs(`document.querySelector('#adminScheduleBody .planning-closed')===null`),true);
    await page.close();
    const member=await newPage({mode,width,height,view:'member',seedClosedDate:date});
    const memberClosed=await member.evalJs(`(()=>{const row=document.querySelector('#scheduleBody .planning-closed'), card=document.querySelector('#scheduleMobile .planning-closed');return {cols:row?.cells.length,span:row?.cells[1]?.colSpan,label:row?.cells[1]?.textContent,roles:card?.querySelectorAll('button').length,grey:row&&getComputedStyle(row.cells[1]).backgroundColor,cardGrey:card&&getComputedStyle(card).backgroundColor}})()`);
    assert.deepEqual(memberClosed,{cols:2,span:5,label:'Fermé',roles:0,grey:'rgb(232, 233, 234)',cardGrey:'rgb(232, 233, 234)'},mode+' member closed day must merge roles');
    await member.close();
  }
  console.log('Closure browser tests: PASS (desktop, tablet, mobile)');

  const desktop=await newPage({mode:'desktop',width:1440,height:900});
  assert.equal(await desktop.evalJs(`document.documentElement.dataset.uiMode`),'desktop');
  assert.equal(await desktop.evalJs(`document.title`),'Planning Bridge');
  assert.notEqual(await desktop.evalJs(`getComputedStyle(document.querySelector('.admin-tabs')).position`),'fixed');
  assert.equal(await desktop.evalJs(`getComputedStyle(document.querySelector('#adminRoot .admin-schedule-wrap')).display`),'block');
  assert.equal(await desktop.evalJs(`getComputedStyle(document.querySelector('#adminRoot .admin-schedule-mobile')).display`),'none');
  assert.equal(await desktop.evalJs(`['2026-09-28','2026-09-29','2026-10-01'].some(d=>document.querySelector('#adminScheduleBody [data-date="'+d+'"]'))`),false,'desktop planning must hide a boundary week once its last referenced day has passed');
  await desktop.evalJs(`document.querySelector('#adminNextMonth').click()`);await sleep(430);
  assert.equal(await desktop.evalJs(`['2026-09-28','2026-09-29','2026-10-01'].some(d=>document.querySelector('#adminScheduleBody [data-date="'+d+'"]'))`),false,'desktop later-month planning must not repeat a fully elapsed boundary week');
  await desktop.evalJs(`document.querySelector('#adminPrevMonth').click()`);await sleep(430);
  assert.equal(await desktop.evalJs(`(()=>{const p=document.querySelector('#adminScheduleBody tr.day-past');if(!p)return [...document.querySelectorAll('#adminScheduleBody tr[data-date]')].every(r=>r.dataset.date>=(()=>{const q=new Intl.DateTimeFormat('en-CA',{timeZone:'Europe/Paris',year:'numeric',month:'2-digit',day:'2-digit'}).formatToParts(new Date()),g=t=>q.find(x=>x.type===t)?.value;return g('year')+'-'+g('month')+'-'+g('day')})());const f=[...document.querySelectorAll('#adminScheduleBody tr')].find(r=>!r.classList.contains('day-past')&&!r.classList.contains('week-separator'));return !!f&&getComputedStyle(p.querySelector('.role-cell')).backgroundColor!==getComputedStyle(f.querySelector('.role-cell')).backgroundColor})()`),true,'desktop admin must skip a fully elapsed current week, while any displayed past rows stay visibly greyed');
  assert.equal(await desktop.evalJs(`(()=>{const r=[...document.querySelectorAll('#adminScheduleBody tr')].find(x=>!x.classList.contains('day-past')&&!x.classList.contains('week-separator'));if(!r)return false;const cells=[...r.querySelectorAll('.role-cell')],avail=cells.at(-1),stack=document.createElement('div');stack.className='role-stack';stack.style.flexDirection='column';for(const n of ['Caroline','Christian','Guillaume','Gérard','Armelle']){const c=document.createElement('span');c.className='role-chip';c.textContent=n;stack.append(c)}const d=avail.querySelector('.admin-role-display');d.replaceChildren(stack);const peer=cells[0],v=peer.querySelector('.admin-role-display').getBoundingClientRect(),c=peer.getBoundingClientRect();return c.height>v.height+15&&Math.abs((v.top+v.height/2)-(c.top+c.height/2))<3})()`),true,'desktop role content must stay vertically centered when Disponible makes the row taller');
  await desktop.evalJs(`document.querySelector('.admin-calendar-edit:not(:disabled)')?.click()`);await sleep(60);
  assert.match(await desktop.evalJs(`document.querySelector('#dayEditorTouchHelp')?.textContent||''`),/Cliquez un membre puis un poste/);
  await desktop.evalJs(`(()=>{for(const b of [...document.querySelectorAll('#adminCorrectionOverlay .day-assignment-remove')])b.click();return true})()`);await sleep(40);
  assert.equal(await desktop.evalJs(`(()=>{const a=document.querySelector('#dayAccueilChoices .day-drop-placeholder')?.getBoundingClientRect(),p=document.querySelector('#dayPresentChoices .day-drop-placeholder')?.getBoundingClientRect();return !!a&&!!p&&Math.abs(a.top-p.top)<2})()`),true,'desktop empty Disponible must align with the other empty role cells');
  assert.equal(await desktop.evalJs(`(()=>{const z=document.querySelector('#dayPresentChoices');z.replaceChildren();const w=document.createElement('div');w.className='day-available-chip-wrap';for(const n of ['Caroline','Christian','Guillaume','Gérard','Armelle','Pascal']){const c=document.createElement('div');c.className='day-available-chip';c.textContent=n;w.append(c)}z.append(w);return getComputedStyle(z).overflowY==='visible'&&z.scrollHeight<=z.clientHeight+1&&document.querySelector('.day-column-available').getBoundingClientRect().height>162})()`),true,'desktop Modifier Disponible must grow instead of becoming an internal scroll box');
  await desktop.evalJs(`document.querySelector('#adminCorrectionClose').click()`);await sleep(40);
  await desktop.evalJs(`document.querySelector('[data-admin-page="members"]').click()`);await sleep(350);
  await desktop.evalJs(`document.querySelector('#memberManageModify').click()`);await sleep(50);
  const desktopModifyTop=Number(await desktop.evalJs(`document.querySelector('#memberModifyPanel .member-modify-dialog').getBoundingClientRect().top`));
  const desktopModifyScroll=Number(await desktop.evalJs(`(()=>{const l=document.querySelector('#memberModifyList');l.scrollTop=l.scrollHeight;return l.scrollTop})()`));
  await desktop.evalJs(`(()=>{const l=document.querySelector('#memberModifyList'),b=l.querySelector('.btn:last-child');window.__stableMemberButton=b;b.click();return true})()`);await sleep(40);
  assert.equal(await desktop.evalJs(`document.querySelector('#memberModifyList .btn:last-child')===window.__stableMemberButton`),true,'desktop member selection must not rebuild the whole picker');
  assert.ok(Math.abs(Number(await desktop.evalJs(`document.querySelector('#memberModifyPanel .member-modify-dialog').getBoundingClientRect().top`))-desktopModifyTop)<2,'desktop member editor should stay anchored when a member is selected');
  assert.ok(Math.abs(Number(await desktop.evalJs(`document.querySelector('#memberModifyList').scrollTop`))-desktopModifyScroll)<3,'desktop member picker must keep its scroll position after selection');
  await desktop.evalJs(`document.querySelector('#memberModifyClose').click()`);await sleep(30);
  await desktop.close();

  const desktopMember=await newPage({mode:'desktop',width:1440,height:900,view:'member'});
  assert.equal(await desktopMember.evalJs(`['2026-09-28','2026-09-29','2026-10-01'].some(d=>document.querySelector('#date-'+d))`),false,'desktop member view must hide a week once its last referenced day has passed');
  assert.equal(await desktopMember.evalJs(`(()=>{const p=document.querySelector('#memberRoot .member-schedule tr.day-past');if(!p)return [...document.querySelectorAll('#memberRoot .member-schedule tbody tr[id^="date-"]')].every(r=>r.id.slice(5)>=(()=>{const q=new Intl.DateTimeFormat('en-CA',{timeZone:'Europe/Paris',year:'numeric',month:'2-digit',day:'2-digit'}).formatToParts(new Date()),g=t=>q.find(x=>x.type===t)?.value;return g('year')+'-'+g('month')+'-'+g('day')})());const f=[...document.querySelectorAll('#memberRoot .member-schedule tbody tr')].find(r=>!r.classList.contains('day-past')&&!r.classList.contains('week-separator'));if(!f)return false;const b=p.querySelector('.member-role-button');return getComputedStyle(b).cursor==='not-allowed'&&getComputedStyle(p.querySelector('.role-cell')).backgroundColor!==getComputedStyle(f.querySelector('.role-cell')).backgroundColor})()`),true,'desktop member must skip a fully elapsed current week, while any displayed past dates stay read-only and greyed');
  assert.equal(await desktopMember.evalJs(`(()=>{const r=[...document.querySelectorAll('#memberRoot .member-schedule tbody tr')].find(x=>!x.classList.contains('week-separator')),b=r?.querySelector('.member-role-cell:last-child .member-role-button'),v=b?.querySelector('.member-role-display');if(!r||!b||!v)return false;const before=r.getBoundingClientRect().height,stack=document.createElement('div');stack.className='role-stack';for(const n of ['Caroline','Christian','Guillaume','Gérard','Armelle','Pascal']){const c=document.createElement('span');c.className='role-chip';c.textContent=n;stack.append(c)}v.replaceChildren(stack);const after=r.getBoundingClientRect().height,cs=[...stack.children].map(x=>x.getBoundingClientRect());return after>before+25&&getComputedStyle(stack).overflowY==='visible'&&stack.scrollHeight<=stack.clientHeight+1&&cs.every((x,i)=>i===0||x.top>=cs[i-1].bottom-1)})()`),true,'desktop member Disponible must stack vertically and grow the row without internal scrolling');
  assert.equal(await desktopMember.evalJs(`(()=>{const v=document.querySelector('#memberRoot .member-role-display'),c=document.createElement('span');c.className='role-chip me';c.textContent='Moi';v.replaceChildren(c);return getComputedStyle(c).color})()`),'rgb(180, 35, 24)','desktop member own name must be red');
  await desktopMember.evalJs(`document.querySelector('#nextMonth').click()`);await sleep(430);
  assert.equal(await desktopMember.evalJs(`['2026-09-28','2026-09-29','2026-10-01'].some(d=>document.querySelector('#date-'+d))`),false,'desktop member later-month view must not repeat a fully elapsed boundary week');
  await desktopMember.close();

  /* Real-device portrait tablet regression: some Android tablets expose a
     CSS viewport around 600–680 px. They must still show one week per row. */
  const tabletNarrow=await newPage({mode:'tablet',width:640,height:1024});
  assert.equal(await tabletNarrow.evalJs(`document.documentElement.dataset.uiMode`),'tablet');
  assert.equal(await tabletNarrow.evalJs(`getComputedStyle(document.querySelector('#adminRoot .admin-schedule-mobile')).gridTemplateColumns.split(' ').length`),3,'narrow real-device tablet portrait must still use three date-card columns');
  assert.equal(await tabletNarrow.evalJs(`(()=>{const cards=[...document.querySelectorAll('#adminScheduleMobile .mobile-date-card')],groups=new Map();for(const c of cards){const r=c.style.getPropertyValue('--tablet-week-row');if(!groups.has(r))groups.set(r,[]);groups.get(r).push(c)}const full=[...groups.values()].find(g=>g.length>=3);if(!full)return false;const tops=full.slice(0,3).map(c=>Math.round(c.getBoundingClientRect().top));return Math.max(...tops)-Math.min(...tops)<2})()`),true,'narrow tablet Monday/Tuesday/Thursday must share one visual row');
  assert.equal(await tabletNarrow.evalJs(`document.documentElement.scrollWidth<=innerWidth+2`),true,'narrow tablet three-column planning must not overflow horizontally');
  assert.equal(await tabletNarrow.evalJs(`(()=>{const seed=[...document.querySelectorAll('#adminScheduleMobile .mobile-role-button')].find(b=>b.querySelector('.mobile-role-empty'));if(!seed)return false;const clone=seed.cloneNode(true);const value=clone.querySelector('.mobile-role-value');value.replaceChildren();const chip=document.createElement('span');chip.className='role-chip';chip.textContent='Christian';value.append(chip);seed.parentElement.append(clone);const a=seed.getBoundingClientRect().height,b=clone.getBoundingClientRect().height;clone.remove();return Math.abs(a-b)<2})()`),true,'a normal filled tablet role must keep the same row height as an empty role');
  assert.equal(await tabletNarrow.evalJs(`(()=>{const parts=new Intl.DateTimeFormat('en-CA',{timeZone:'Europe/Paris',year:'numeric',month:'2-digit',day:'2-digit'}).formatToParts(new Date()),g=t=>parts.find(p=>p.type===t)?.value,today=g('year')+'-'+g('month')+'-'+g('day'),shown=[...document.querySelectorAll('#adminScheduleMobile .mobile-date-card')].map(c=>c.dataset.date),[y,m,d]=today.split('-').map(Number),dt=new Date(Date.UTC(y,m-1,d)),wd=dt.getUTCDay(),daysToMonday=wd===0?1:8-wd,next=new Date(dt);next.setUTCDate(dt.getUTCDate()+daysToMonday);const nextMonday=next.getUTCFullYear()+'-'+String(next.getUTCMonth()+1).padStart(2,'0')+'-'+String(next.getUTCDate()).padStart(2,'0'),remaining=[];for(let i=0;i<=6-wd;i++){const x=new Date(dt);x.setUTCDate(dt.getUTCDate()+i);if([1,2,4].includes(x.getUTCDay()))remaining.push(x)}return remaining.length?true:shown.every(s=>s>=nextMonday)})()`),true,'tablet admin must start on next week once the current week has no open day left');
  assert.equal(await tabletNarrow.evalJs(`(()=>{const past=[...document.querySelectorAll('#adminScheduleMobile .mobile-date-card.day-past')];return past.every(c=>[...c.querySelectorAll('button')].every(b=>b.disabled))})()`),true,'past current-week tablet admin cards must stay read-only');
  assert.equal(await tabletNarrow.evalJs(`(()=>{const p=document.querySelector('#adminScheduleMobile .mobile-date-card.day-past > .admin-calendar-edit');if(!p)return true;const f=document.querySelector('#adminScheduleMobile .mobile-date-card:not(.day-past) > .admin-calendar-edit');return !!f&&getComputedStyle(p).backgroundColor!==getComputedStyle(f).backgroundColor&&getComputedStyle(p).cursor==='not-allowed'})()`),true,'past tablet full-day edit buttons must be greyed like the rest of the card when past dates are displayed');
  assert.equal(await tabletNarrow.evalJs(`(()=>{const row=document.querySelector('#adminScheduleMobile .admin-mobile-role:not(:disabled)');if(!row)return false;const chip=document.createElement('span');chip.className='role-chip';chip.textContent='Guillaume';row.querySelector('.mobile-role-value').replaceChildren(chip);const c=chip.getBoundingClientRect(),r=row.getBoundingClientRect();return chip.scrollWidth<=chip.clientWidth+1&&c.right<=r.right-7})()`),true,'tablet admin must display Guillaume completely inside its name bubble');
  assert.equal(await tabletNarrow.evalJs(`(()=>{const card=document.querySelector('#adminScheduleMobile .mobile-date-card:not(.day-past)'),row=card?.querySelector('.mobile-roles .admin-mobile-role:last-child'),v=row?.querySelector('.mobile-role-value');if(!v)return false;v.replaceChildren();for(const n of ['Caroline','Guillaume']){const c=document.createElement('span');c.className='role-chip';c.textContent=n;v.append(c)}const [a,b]=v.querySelectorAll('.role-chip'),ra=a.getBoundingClientRect(),rb=b.getBoundingClientRect();return rb.top>=ra.bottom-1})()`),true,'tablet admin Disponible names must stack vertically');
  assert.equal(await tabletNarrow.evalJs(`['2026-09-28','2026-09-29','2026-10-01'].some(d=>document.querySelector('#adminScheduleMobile .mobile-date-card[data-date="'+d+'"]'))`),false,'tablet planning must hide a week once its last referenced day has passed');
  assert.equal(await tabletNarrow.evalJs(`(()=>{const p=document.querySelector('#adminScheduleMobile .mobile-date-card.day-past');if(!p)return true;const f=[...document.querySelectorAll('#adminScheduleMobile .mobile-date-card')].find(x=>!x.classList.contains('day-past'));return !!f&&getComputedStyle(p).backgroundColor!==getComputedStyle(f).backgroundColor})()`),true,'past tablet dates must be visibly greyed when they are displayed');
  await tabletNarrow.evalJs(`document.querySelector('#adminNextMonth').click()`);await sleep(430);
  assert.equal(await tabletNarrow.evalJs(`(()=>{const ds=['2026-09-28','2026-09-29','2026-10-01'],cs=ds.map(d=>document.querySelector('#adminScheduleMobile .mobile-date-card[data-date="'+d+'"]'));return cs.some(Boolean)})()`),false,'tablet later-month planning must not repeat a fully elapsed boundary week');
  await tabletNarrow.close();

  const tabletMember=await newPage({mode:'tablet',width:712,height:1138,view:'member'});
  assert.equal(await tabletMember.evalJs(`document.documentElement.dataset.uiMode`),'tablet');
  assert.equal(await tabletMember.evalJs(`getComputedStyle(document.querySelector('#memberRoot .member-schedule-wrap')).display`),'none');
  assert.equal(await tabletMember.evalJs(`getComputedStyle(document.querySelector('#memberRoot .member-schedule-mobile')).display`),'grid');
  assert.equal(await tabletMember.evalJs(`getComputedStyle(document.querySelector('#memberRoot .member-schedule-mobile')).gridTemplateColumns.split(' ').length`),3,'standard tablet portrait member planning should place the three open weekdays on one row');
  assert.equal(await tabletMember.evalJs(`(()=>{const cards=[...document.querySelectorAll('#scheduleMobile .mobile-date-card')],groups=new Map();for(const c of cards){const r=c.style.getPropertyValue('--tablet-week-row');if(!groups.has(r))groups.set(r,[]);groups.get(r).push(c)}const full=[...groups.values()].find(g=>g.length>=3);if(!full)return false;const tops=full.slice(0,3).map(c=>Math.round(c.getBoundingClientRect().top));return Math.max(...tops)-Math.min(...tops)<2})()`),true,'the three dates of a complete tablet week must share one visual row');
  assert.match(await tabletMember.evalJs(`document.querySelector('#memberMobilePlanningHelp')?.textContent||''`),/Touchez une case libre/);
  assert.equal(await tabletMember.evalJs(`getComputedStyle(document.querySelector('#scheduleMobile .mobile-date-status.alert')).display`),'none','tablet member cards should not repeat x-to-fill tags');
  assert.equal(await tabletMember.evalJs(`getComputedStyle(document.querySelector('#scheduleMobile .mobile-date-missing')).display`),'none','tablet member cards should not repeat missing-role tags');
  assert.equal(await tabletMember.evalJs(`(()=>{const parts=new Intl.DateTimeFormat('en-CA',{timeZone:'Europe/Paris',year:'numeric',month:'2-digit',day:'2-digit'}).formatToParts(new Date()),g=t=>parts.find(p=>p.type===t)?.value,today=g('year')+'-'+g('month')+'-'+g('day'),cards=[...document.querySelectorAll('#scheduleMobile .mobile-date-card')],shown=cards.map(c=>c.id.replace('mobile-date-','')),[y,m,d]=today.split('-').map(Number),dt=new Date(Date.UTC(y,m-1,d)),wd=dt.getUTCDay(),daysToMonday=wd===0?1:8-wd,next=new Date(dt);next.setUTCDate(dt.getUTCDate()+daysToMonday);const nextMonday=next.getUTCFullYear()+'-'+String(next.getUTCMonth()+1).padStart(2,'0')+'-'+String(next.getUTCDate()).padStart(2,'0'),remaining=[];for(let i=0;i<=6-wd;i++){const x=new Date(dt);x.setUTCDate(dt.getUTCDate()+i);if([1,2,4].includes(x.getUTCDay()))remaining.push(x)}return remaining.length?true:shown.every(s=>s>=nextMonday)})()`),true,'tablet member view must start on next week once the current week has no open day left');
  assert.equal(await tabletMember.evalJs(`(()=>{const cards=[...document.querySelectorAll('#scheduleMobile .mobile-date-card')].filter(c=>!c.classList.contains('day-past'));if(cards.length<2)return false;const before=getComputedStyle(cards[1]).backgroundColor;cards[0].classList.add('day-complete');return getComputedStyle(cards[0]).backgroundColor!==before})()`),true,'tablet member complete days must have a visible green variation');
  assert.ok(Number(await tabletMember.evalJs(`parseFloat(getComputedStyle(document.querySelector('#scheduleMobile .mobile-role-button')).minHeight)`))>=44);
  assert.equal(await tabletMember.evalJs(`(()=>{const v=document.querySelector('#scheduleMobile .mobile-role-value'),c=document.createElement('span');c.className='role-chip me';c.textContent='Moi';v.replaceChildren(c);return getComputedStyle(c).color})()`),'rgb(180, 35, 24)','tablet member own name must be red');
  assert.equal(await tabletMember.evalJs(`document.documentElement.scrollWidth<=innerWidth+2`),true,'tablet portrait member view must fit viewport');
  assert.equal(await tabletMember.evalJs(`['2026-09-28','2026-09-29','2026-10-01'].some(d=>document.querySelector('#mobile-date-'+d))`),false,'tablet member view must hide a week once its last referenced day has passed');
  await tabletMember.evalJs(`document.querySelector('#nextMonth').click()`);await sleep(430);
  assert.equal(await tabletMember.evalJs(`(()=>{const ds=['2026-09-28','2026-09-29','2026-10-01'],cs=ds.map(d=>document.querySelector('#mobile-date-'+d));return cs.some(Boolean)})()`),false,'tablet member later-month view must not repeat a fully elapsed boundary week');
  await tabletMember.close();

  const tabletMemberLandscape=await newPage({mode:'tablet',width:1138,height:712,view:'member'});
  assert.equal(await tabletMemberLandscape.evalJs(`getComputedStyle(document.querySelector('#memberRoot .member-schedule-wrap')).display`),'block');
  assert.equal(await tabletMemberLandscape.evalJs(`getComputedStyle(document.querySelector('#memberRoot .member-schedule-mobile')).display`),'none');
  assert.equal(await tabletMemberLandscape.evalJs(`document.querySelector('#memberRoot .member-schedule-wrap').scrollWidth<=document.querySelector('#memberRoot .member-schedule-wrap').clientWidth+2`),true,'tablet landscape member planning should fit without horizontal swipe');
  assert.equal(await tabletMemberLandscape.evalJs(`document.documentElement.scrollWidth<=innerWidth+2`),true);
  assert.equal(await tabletMemberLandscape.evalJs(`(()=>{const v=document.querySelector('#memberRoot .member-role-display'),c=document.createElement('span');c.className='role-chip me';c.textContent='Moi';v.replaceChildren(c);return getComputedStyle(c).color})()`),'rgb(180, 35, 24)','tablet landscape member own name must be red');
  await tabletMemberLandscape.close();

  const tablet=await newPage({mode:'tablet',width:712,height:1138});
  assert.equal(await tablet.evalJs(`document.documentElement.dataset.uiMode`),'tablet');
  assert.equal(await tablet.evalJs(`getComputedStyle(document.querySelector('#adminRoot .admin-schedule-wrap')).display`),'none','tablet portrait must avoid the clipped wide planning table');
  assert.equal(await tablet.evalJs(`getComputedStyle(document.querySelector('#adminRoot .admin-schedule-mobile')).display`),'grid');
  assert.equal(await tablet.evalJs(`getComputedStyle(document.querySelector('#adminRoot .admin-schedule-mobile')).gridTemplateColumns.split(' ').length`),3,'standard tablet portrait planning should use three date-card columns');
  assert.ok(Number(await tablet.evalJs(`document.querySelectorAll('#adminScheduleMobile .mobile-date-card').length`))>0);
  assert.match(await tablet.evalJs(`document.querySelector('#adminMobilePlanningHelp')?.textContent||''`),/Touchez un poste/);
  assert.equal(await tablet.evalJs(`getComputedStyle(document.querySelector('#adminScheduleMobile .mobile-date-status.alert')).display`),'none','tablet admin cards should not repeat x-to-fill tags');
  assert.equal(await tablet.evalJs(`getComputedStyle(document.querySelector('#adminScheduleMobile .mobile-date-missing')).display`),'none','tablet admin cards should not repeat missing-role tags');
  assert.equal(await tablet.evalJs(`(()=>{const cards=[...document.querySelectorAll('#adminScheduleMobile .mobile-date-card')].filter(c=>!c.classList.contains('day-past'));if(cards.length<2)return false;const before=getComputedStyle(cards[1]).backgroundColor;cards[0].classList.add('day-complete');return getComputedStyle(cards[0]).backgroundColor!==before})()`),true,'tablet admin complete days must have a visible green variation');
  assert.equal(await tablet.evalJs(`document.documentElement.scrollWidth<=innerWidth+2`),true,'tablet portrait body must not overflow horizontally');
  assert.ok(Number(await tablet.evalJs(`parseFloat(getComputedStyle(document.querySelector('#adminScheduleMobile .admin-calendar-edit')).minHeight)`))>=44);

  await tablet.evalJs(`document.querySelector('#adminScheduleMobile .admin-mobile-role:not(:disabled)')?.click()`);await sleep(70);
  assert.equal(await tablet.evalJs(`document.querySelector('#adminCellOverlay').classList.contains('hidden')`),false,'tablet direct role edit must open');
  assert.equal(await tablet.evalJs(`document.querySelector('#adminCellMobileSearch')!==null`),true);
  assert.equal(await tablet.evalJs(`getComputedStyle(document.querySelector('#adminCellMobileSearchWrap')).display`),'none','tablet direct role editor should show choices directly, without search');
  assert.equal(await tablet.evalJs(`getComputedStyle(document.querySelector('#adminCellRoleChoices')).gridTemplateColumns.split(' ').length`),2,'tablet direct role choices should use two columns');
  await tablet.evalJs(`document.querySelector('#adminCellClose').click()`);await sleep(40);

  await tablet.evalJs(`document.querySelector('[data-admin-page="members"]').click()`);await sleep(350);
  assert.equal(await tablet.evalJs(`document.querySelector('#mobileMembersSearch')!==null`),true,'tablet member management must provide search');
  assert.notEqual(await tablet.evalJs(`getComputedStyle(document.querySelector('#mobileMembersSearchWrap')).display`),'none');
  assert.equal(await tablet.evalJs(`getComputedStyle(document.querySelector('#adminMembers .members-table thead')).display`),'none','tablet portrait members should be cards');
  assert.equal(await tablet.evalJs(`getComputedStyle(document.querySelector('#membersTable')).gridTemplateColumns.split(' ').length`),2,'tablet portrait member cards should use two columns');
  assert.equal(await tablet.evalJs(`getComputedStyle(document.querySelector('#membersTable tr')).display`),'grid');
  await tablet.evalJs(`document.querySelector('#membersTable .member-state-pill')?.click()`);await sleep(70);
  assert.equal(await tablet.evalJs(`document.querySelector('#memberQuickPanel').classList.contains('hidden')`),false,'tablet status tap must open member details instead of toggling immediately');
  assert.equal(await tablet.evalJs(`document.querySelector('#memberQuickHeadActions')?.contains(document.querySelector('#memberQuickToggle'))`),true,'tablet member status action must sit in the header beside Fermer');
  assert.equal(await tablet.evalJs(`document.querySelectorAll('#memberQuickLinkActions .btn').length`),3,'tablet personal-link actions must stay grouped together');
  assert.equal(await tablet.evalJs(`(()=>{const xs=[...document.querySelectorAll('#memberQuickLinkActions .btn')].map(x=>x.getBoundingClientRect().top);return xs.length===3&&Math.max(...xs)-Math.min(...xs)<2})()`),true,'tablet personal-link actions must share one row');
  assert.equal(await tablet.evalJs(`document.querySelectorAll('#memberQuickPanel .member-quick-actions .btn').length`),1,'only the member edit action should remain outside the link block');
  await tablet.evalJs(`document.querySelector('#memberQuickClose').click()`);await sleep(40);
  await tablet.evalJs(`document.querySelector('#memberManageModify').click()`);await sleep(50);
  const tabletModifyTop=Number(await tablet.evalJs(`document.querySelector('#memberModifyPanel .member-modify-dialog').getBoundingClientRect().top`));
  const tabletModifyScroll=Number(await tablet.evalJs(`(()=>{const l=document.querySelector('#memberModifyList');l.scrollTop=l.scrollHeight;return l.scrollTop})()`));
  await tablet.evalJs(`(()=>{const l=document.querySelector('#memberModifyList'),b=l.querySelector('.btn:last-child');window.__stableTabletMemberButton=b;b.click();return true})()`);await sleep(40);
  assert.equal(await tablet.evalJs(`document.querySelector('#memberModifyList .btn:last-child')===window.__stableTabletMemberButton`),true,'tablet member selection must not rebuild the whole picker');
  assert.ok(Math.abs(Number(await tablet.evalJs(`document.querySelector('#memberModifyPanel .member-modify-dialog').getBoundingClientRect().top`))-tabletModifyTop)<2,'tablet member editor should stay anchored when a member is selected');
  assert.ok(Math.abs(Number(await tablet.evalJs(`document.querySelector('#memberModifyList').scrollTop`))-tabletModifyScroll)<3,'tablet member picker must keep its scroll position after selection');
  await tablet.evalJs(`document.querySelector('#memberModifyClose').click()`);await sleep(30);

  await tablet.evalJs(`document.querySelector('[data-admin-page="calendar"]').click()`);await sleep(350);
  await tablet.evalJs(`document.querySelector('#adminScheduleMobile .admin-calendar-edit:not(:disabled)')?.click()`);await sleep(70);
  assert.equal(await tablet.evalJs(`document.querySelector('#adminCorrectionOverlay').classList.contains('hidden')`),false);
  assert.equal(await tablet.evalJs(`document.querySelector('#adminCorrectionOverlay .day-editor-columns').scrollWidth<=document.querySelector('#adminCorrectionOverlay .day-editor-columns').clientWidth+2`),true,'tablet portrait day editor must not require horizontal swiping');
  assert.equal(await tablet.evalJs(`getComputedStyle(document.querySelector('#adminCorrectionOverlay .day-editor-columns')).gridTemplateColumns.split(' ').length`),1);
  assert.equal(await tablet.evalJs(`getComputedStyle(document.querySelector('#adminCorrectionOverlay .day-column-role')).display`),'none');
  assert.equal(await tablet.evalJs(`document.querySelector('#dayEditorQuickRoles').classList.contains('hidden')`),false,'tablet portrait editor must show current assignments before selection');
  assert.equal(await tablet.evalJs(`document.querySelector('#dayEditorMobileSearch')!==null`),true,'tablet portrait day editor must provide member search');
  assert.notEqual(await tablet.evalJs(`getComputedStyle(document.querySelector('#dayEditorMobileSearchWrap')).display`),'none');
  assert.equal(await tablet.evalJs(`getComputedStyle(document.querySelector('#dayMemberPool')).gridTemplateColumns.split(' ').length`),2,'tablet portrait member picker should use two columns');
  assert.equal(await tablet.evalJs(`getComputedStyle(document.querySelector('#dayMemberPool')).touchAction`),'pan-y','tablet full-day member list must allow vertical touch scrolling');
  assert.equal(await tablet.evalJs(`(()=>{const p=document.querySelector('#dayMemberPool'),seed=p.querySelector('.day-member-source-item');if(!seed)return false;for(let i=0;i<20;i++)p.append(seed.cloneNode(true));p.scrollTop=90;return p.scrollHeight>p.clientHeight&&p.scrollTop>0})()`),true,'tablet full-day member list must actually scroll when it contains many members');
  assert.ok(Number(await tablet.evalJs(`document.querySelectorAll('#dayMemberPool .day-member-source-status').length`))>0);
  await tablet.evalJs(`document.querySelector('#dayMemberPool .day-member-source-item')?.click()`);await sleep(70);
  assert.match(await tablet.evalJs(`document.querySelector('#dayEditorQuickSelected')?.textContent||''`),/choisissez une action/);
  assert.equal(await tablet.evalJs(`getComputedStyle(document.querySelector('#dayEditorQuickRoles .day-editor-quick-buttons')).gridTemplateColumns.split(' ').length`),2);
  assert.ok(Number(await tablet.evalJs(`parseFloat(getComputedStyle(document.querySelector('#dayEditorQuickRoles button')).minHeight)`))>=44);
  await tablet.evalJs(`document.querySelector('#adminCorrectionClose').click()`);await sleep(40);
  await tablet.close();

  const tabletLandscape=await newPage({mode:'tablet',width:1138,height:712});
  assert.equal(await tabletLandscape.evalJs(`document.documentElement.dataset.uiMode`),'tablet');
  assert.equal(await tabletLandscape.evalJs(`getComputedStyle(document.querySelector('#adminRoot .admin-schedule-wrap')).display`),'none','tablet landscape uses the master/detail planning workspace');
  assert.equal(await tabletLandscape.evalJs(`getComputedStyle(document.querySelector('#adminRoot .admin-schedule-mobile')).display`),'none');
  assert.equal(await tabletLandscape.evalJs(`getComputedStyle(document.querySelector('#tabletCalendarSplit')).display`),'grid');
  assert.ok(Number(await tabletLandscape.evalJs(`document.querySelectorAll('#tabletCalendarDateList .tablet-date-item').length`))>0,'tablet landscape must list planning dates');
  assert.ok((await tabletLandscape.evalJs(`document.querySelector('#tabletCalendarInspector h3')?.textContent||''`)).length>0,'tablet landscape must show selected day details');
  assert.equal(await tabletLandscape.evalJs(`document.documentElement.scrollWidth<=innerWidth+2`),true,'tablet landscape body must fit viewport');
  assert.equal(await tabletLandscape.evalJs(`([...document.querySelectorAll('#tabletCalendarDateList .tablet-date-item-status')].every(x=>x.textContent.trim()==='Fermé'))`),true,'tablet landscape date list should not repeat complete/missing tags');
  assert.equal(await tabletLandscape.evalJs(`document.querySelectorAll('#tabletCalendarDateList .tablet-date-item-missing').length`),0,'tablet landscape date list should not repeat missing-role text');
  assert.equal(await tabletLandscape.evalJs(`(()=>{const xs=[...document.querySelectorAll('#tabletCalendarDateList .tablet-date-item')];if(xs.length<2)return false;const before=getComputedStyle(xs[1]).backgroundColor;xs[0].classList.add('complete');return getComputedStyle(xs[0]).backgroundColor!==before})()`),true,'tablet landscape complete dates must have a visible green variation');
  await tabletLandscape.evalJs(`document.querySelector('#tabletCalendarInspector .tablet-inspector-role:not(:disabled)')?.click()`);await sleep(60);
  assert.equal(await tabletLandscape.evalJs(`document.querySelector('#adminCellOverlay').classList.contains('hidden')`),true,'tablet landscape quick role edit must stay inline');
  assert.notEqual(await tabletLandscape.evalJs(`getComputedStyle(document.querySelector('#tabletCalendarRoleEditor')).display`),'none','tablet landscape must expose inline role editor');
  assert.equal(await tabletLandscape.evalJs(`document.querySelector('#tabletCalendarRoleEditor .tablet-inline-editor-search')===null`),true,'tablet landscape direct role edit should not include search');
  assert.ok(Number(await tabletLandscape.evalJs(`document.querySelectorAll('#tabletCalendarRoleEditor .tablet-inline-choice').length`))>0);

  await tabletLandscape.evalJs(`document.querySelector('[data-admin-page="members"]').click()`);await sleep(300);
  assert.notEqual(await tabletLandscape.evalJs(`getComputedStyle(document.querySelector('#mobileMembersSearchWrap')).display`),'none','tablet landscape still offers member search');
  assert.equal(await tabletLandscape.evalJs(`getComputedStyle(document.querySelector('#adminMembers .members-table-wrap')).display`),'none','tablet landscape members use master/detail instead of the wide table');
  assert.equal(await tabletLandscape.evalJs(`getComputedStyle(document.querySelector('#tabletMembersSplit')).display`),'grid');
  assert.equal(await tabletLandscape.evalJs(`document.querySelectorAll('#tabletMembersFilters .tablet-member-filter').length`),3,'tablet member workspace must expose status filters');
  assert.ok(Number(await tabletLandscape.evalJs(`document.querySelectorAll('#tabletMembersList .tablet-member-list-item').length`))>0);
  assert.ok((await tabletLandscape.evalJs(`document.querySelector('#tabletMemberDetail h3')?.textContent||''`)).length>0,'tablet member detail must stay visible');
  assert.equal(await tabletLandscape.evalJs(`document.querySelectorAll('#tabletMemberDetail .tablet-member-detail-head-actions .tablet-member-toggle').length`),1,'tablet member status action must be in the detail header');
  assert.equal(await tabletLandscape.evalJs(`document.querySelectorAll('#tabletMemberDetail .tablet-member-link-actions .btn').length`),3,'tablet member link actions must be grouped together');
  assert.equal(await tabletLandscape.evalJs(`document.querySelectorAll('#tabletMemberDetail .tablet-member-detail-actions .btn').length`),1,'tablet member footer should only contain Modify');
  const firstTabletMember=await tabletLandscape.evalJs(`document.querySelector('#tabletMembersList .tablet-member-list-item')?.dataset.memberId||''`);
  await tabletLandscape.evalJs(`(()=>{const xs=[...document.querySelectorAll('#tabletMembersList .tablet-member-list-item')];(xs[1]||xs[0])?.click();return true})()`);await sleep(40);
  assert.ok((await tabletLandscape.evalJs(`document.querySelector('#tabletMemberDetail h3')?.textContent||''`)).length>0);
  assert.equal(await tabletLandscape.evalJs(`document.querySelector('#memberQuickPanel').classList.contains('hidden')`),true,'tablet landscape list selection must not open a modal');

  await tabletLandscape.evalJs(`document.querySelector('[data-admin-page="calendar"]').click()`);await sleep(300);
  await tabletLandscape.evalJs(`document.querySelector('#tabletCalendarInspector .tablet-inspector-actions .btn')?.click()`);await sleep(70);
  assert.equal(await tabletLandscape.evalJs(`document.querySelector('#adminCorrectionOverlay').classList.contains('hidden')`),false,'full-day edit remains available from the inspector');
  assert.equal(await tabletLandscape.evalJs(`getComputedStyle(document.querySelector('#adminCorrectionOverlay .day-editor-columns')).gridTemplateColumns.split(' ').length`),6,'tablet landscape full editor keeps all six columns');
  assert.equal(await tabletLandscape.evalJs(`document.querySelector('#adminCorrectionOverlay .day-editor-columns').scrollWidth<=document.querySelector('#adminCorrectionOverlay .day-editor-columns').clientWidth+2`),true,'tablet landscape editor should fit without horizontal swipe');
  assert.notEqual(await tabletLandscape.evalJs(`getComputedStyle(document.querySelector('#adminCorrectionOverlay .day-column-role')).display`),'none');
  assert.equal(await tabletLandscape.evalJs(`document.querySelector('#dayEditorMobileSearch')!==null`),true);
  assert.equal(await tabletLandscape.evalJs(`getComputedStyle(document.querySelector('#dayMemberPool')).touchAction`),'pan-y','tablet landscape full-day member list must allow vertical touch scrolling');
  await tabletLandscape.evalJs(`document.querySelector('#adminCorrectionClose').click()`);await sleep(30);
  await tabletLandscape.close();

  const mobileMember=await newPage({mode:'mobile',width:375,height:667,view:'member'});
  assert.equal(await mobileMember.evalJs(`document.documentElement.dataset.uiMode`),'mobile');
  assert.equal(await mobileMember.evalJs(`getComputedStyle(document.querySelector('#scheduleMobile .mobile-date-status.alert')).display`),'none','mobile member cards should not repeat x-to-fill tags');
  assert.equal(await mobileMember.evalJs(`getComputedStyle(document.querySelector('#scheduleMobile .mobile-date-missing')).display`),'none','mobile member cards should not repeat missing-role tags');
  assert.equal(await mobileMember.evalJs(`(()=>{const host=document.querySelector('#scheduleMobile .mobile-role-value');const chip=document.createElement('span');chip.className='role-chip';chip.textContent='Un nom de membre volontairement très long';host.append(chip);return getComputedStyle(chip).whiteSpace})()`),'normal','mobile member names must wrap instead of being clipped');
  assert.equal(await mobileMember.evalJs(`(()=>{const v=document.querySelector('#scheduleMobile .mobile-role-value'),c=document.createElement('span');c.className='role-chip me';c.textContent='Moi';v.replaceChildren(c);return getComputedStyle(c).color})()`),'rgb(180, 35, 24)','mobile member own name must be red');
  await mobileMember.close();

  const mobile=await newPage({mode:'mobile',width:375,height:667});
  assert.equal(await mobile.evalJs(`document.documentElement.dataset.uiMode`),'mobile');
  assert.equal(await mobile.evalJs(`getComputedStyle(document.querySelector('.admin-tabs')).position`),'fixed');
  assert.equal(await mobile.evalJs(`document.querySelector('[data-admin-page="members"]').innerText.trim()`),'Membres');
  assert.equal(await mobile.evalJs(`document.querySelector('[data-admin-page="members"]').innerText.includes('Gestion des membres')`),false);
  assert.equal(await mobile.evalJs(`(()=>{const a=[...document.querySelectorAll('.admin-tabs a')].map(x=>x.getBoundingClientRect());return a.every((r,i)=>r.left>=0&&r.right<=innerWidth+1&&(i===0||r.left>=a[i-1].right-1))})()`),true,'mobile bottom nav must fit without overlap');
  assert.equal(await mobile.evalJs(`document.querySelectorAll('.admin-tabs a').length`),3,'mobile admin nav must expose exactly three destinations');
  assert.equal(await mobile.evalJs(`(()=>{const n=document.querySelector('.admin-tabs').getBoundingClientRect();return Math.abs(((n.left+n.right)/2)-(document.documentElement.clientWidth/2))<2})()`),true,'mobile admin nav must be centered');
  assert.equal(await mobile.evalJs(`document.documentElement.scrollWidth<=innerWidth+2`),true,'mobile body must not overflow horizontally');
  assert.equal(await mobile.evalJs(`(()=>{const b=document.querySelector('#adminRoot .brand').getBoundingClientRect(),x=document.querySelector('#adminExit').getBoundingClientRect();return b.right<=x.left+1})()`),true,'mobile brand and logout must not overlap');
  assert.ok(Number(await mobile.evalJs(`parseFloat(getComputedStyle(document.querySelector('#adminRoot .top-actions .btn')).minHeight)`))>=44);
  assert.equal(await mobile.evalJs(`getComputedStyle(document.querySelector('#adminRoot .admin-schedule-wrap')).display`),'none');
  assert.equal(await mobile.evalJs(`getComputedStyle(document.querySelector('#adminRoot .admin-schedule-mobile')).display`),'grid');
  assert.ok(Number(await mobile.evalJs(`document.querySelectorAll('#adminScheduleMobile .mobile-date-card').length`))>0,'mobile admin planning must render date cards');
  assert.ok(Number(await mobile.evalJs(`document.querySelectorAll('#adminScheduleMobile .mobile-date-status').length`))>0,'mobile date cards keep semantic coverage status in the DOM');
  assert.equal(await mobile.evalJs(`getComputedStyle(document.querySelector('#adminScheduleMobile .mobile-date-status.alert')).display`),'none','mobile admin cards should not repeat x-to-fill tags');
  assert.equal(await mobile.evalJs(`getComputedStyle(document.querySelector('#adminScheduleMobile .mobile-date-missing')).display`),'none','mobile admin cards should not repeat missing-role tags');
  assert.equal(await mobile.evalJs(`(()=>{const host=document.querySelector('#adminScheduleMobile .mobile-role-value');const chip=document.createElement('span');chip.className='role-chip';chip.textContent='Un nom de membre volontairement très long';host.append(chip);return getComputedStyle(chip).whiteSpace})()`),'normal','mobile admin names must use the same non-clipping behaviour as member names');
  assert.match(await mobile.evalJs(`document.querySelector('#adminMobilePlanningHelp')?.textContent||''`),/Touchez un poste/);
  assert.equal(await mobile.evalJs(`document.querySelector('#adminScheduleMobile .admin-calendar-edit')?.textContent.trim()`),'Modifier la journée');
  assert.equal(await mobile.evalJs(`document.querySelector('#adminScheduleMobile .mobile-role-button')?.getBoundingClientRect().width<=document.querySelector('#adminScheduleMobile .mobile-date-card')?.getBoundingClientRect().width`),true,'mobile role rows must fit inside cards');
  await mobile.evalJs(`document.querySelector('#adminScheduleMobile .admin-mobile-role:not(:disabled)')?.click()`);await sleep(60);
  assert.equal(await mobile.evalJs(`document.querySelector('#adminCellOverlay').classList.contains('hidden')`),false,'tapping a role row must open direct role editing');
  assert.ok((await mobile.evalJs(`document.querySelector('#adminCellContext')?.textContent||''`)).length>0);
  assert.equal(await mobile.evalJs(`document.querySelector('#adminCellMobileSearch')!==null`),true);
  assert.equal(await mobile.evalJs(`getComputedStyle(document.querySelector('#adminCellMobileSearchWrap')).display`),'none','mobile direct role editor should show the member list directly, without search');
  await mobile.evalJs(`document.querySelector('#adminCellClose').click()`);await sleep(40);

  await mobile.evalJs(`document.querySelector('[data-admin-page="members"]').click()`);await sleep(350);
  assert.equal(await mobile.evalJs(`document.querySelector('[data-admin-view="members"]').classList.contains('hidden')`),false);
  assert.equal(await mobile.evalJs(`document.querySelector('#adminMembers .members-table-wrap').scrollWidth<=document.querySelector('#adminMembers .members-table-wrap').clientWidth+2`),true);
  assert.equal(await mobile.evalJs(`getComputedStyle(document.querySelector('#adminMembers .members-table thead')).display`),'none','mobile members must be a card list, not a wide table');
  assert.equal(await mobile.evalJs(`getComputedStyle(document.querySelector('#membersTable')).display`),'grid');
  assert.equal(await mobile.evalJs(`getComputedStyle(document.querySelector('#membersTable tr')).display`),'grid');
  assert.equal(await mobile.evalJs(`document.querySelector('#mobileMembersSearch')!==null`),true,'mobile members must provide search');
  assert.equal(await mobile.evalJs(`document.querySelector('#memberManageRotateAll')?.textContent.trim()`),'Renouveler tous');
  const mobileMembersVisibleBefore=Number(await mobile.evalJs(`[...document.querySelectorAll('#membersTable tr')].filter(r=>!r.hidden).length`));
  await mobile.evalJs(`(()=>{const i=document.querySelector('#mobileMembersSearch');i.value='zzzz-introuvable';i.dispatchEvent(new Event('input',{bubbles:true}));return true})()`);await sleep(30);
  assert.equal(Number(await mobile.evalJs(`[...document.querySelectorAll('#membersTable tr')].filter(r=>!r.hidden).length`)),0,'mobile member search must filter cards');
  await mobile.evalJs(`(()=>{const i=document.querySelector('#mobileMembersSearch');i.value='';i.dispatchEvent(new Event('input',{bubbles:true}));return true})()`);await sleep(30);
  assert.equal(Number(await mobile.evalJs(`[...document.querySelectorAll('#membersTable tr')].filter(r=>!r.hidden).length`)),mobileMembersVisibleBefore);
  await mobile.evalJs(`document.querySelector('#membersTable .member-state-pill')?.click()`);await sleep(60);
  assert.equal(await mobile.evalJs(`document.querySelector('#memberQuickPanel').classList.contains('hidden')`),false,'mobile status pill must open details instead of toggling immediately');
  await mobile.evalJs(`document.querySelector('#memberQuickClose').click()`);await sleep(40);
  await mobile.evalJs(`document.querySelector('#membersTable tr')?.click()`);await sleep(60);
  assert.equal(await mobile.evalJs(`document.querySelector('#memberQuickPanel').classList.contains('hidden')`),false);
  assert.equal(await mobile.evalJs(`(()=>{const d=document.querySelector('#memberQuickPanel .member-quick-dialog').getBoundingClientRect();return d.bottom>=innerHeight-2})()`),true,'mobile member details must behave as a bottom sheet');
  assert.equal(await mobile.evalJs(`document.querySelector('#memberQuickHeadActions')?.contains(document.querySelector('#memberQuickToggle'))`),true,'mobile Activate/Deactivate must sit in the header beside Close');
  assert.equal(await mobile.evalJs(`document.querySelectorAll('#memberQuickLinkActions .btn').length`),3,'mobile personal-link actions must be grouped inside the link block');
  assert.equal(await mobile.evalJs(`document.querySelectorAll('#memberQuickPanel .member-quick-actions .btn').length`),1,'mobile member footer should only contain Modify');
  await mobile.evalJs(`document.querySelector('#memberQuickClose').click()`);await sleep(40);


  await mobile.evalJs(`document.querySelector('[data-admin-page="calendar"]').click()`);await sleep(350);
  await mobile.evalJs(`document.querySelector('.admin-calendar-edit')?.click()`);await sleep(60);
  assert.equal(await mobile.evalJs(`document.body.style.position`),'fixed','mobile day editor must lock the page behind the modal');
  assert.equal(await mobile.evalJs(`document.querySelector('#adminCorrectionOverlay .day-editor-columns').scrollWidth<=document.querySelector('#adminCorrectionOverlay .day-editor-columns').clientWidth+2`),true,'mobile day editor must not require horizontal swiping');
  assert.equal(await mobile.evalJs(`getComputedStyle(document.querySelector('#adminCorrectionOverlay .day-editor-columns')).gridTemplateColumns.split(' ').length`),1,'mobile day editor must use one vertical member flow');
  assert.equal(await mobile.evalJs(`getComputedStyle(document.querySelector('#adminCorrectionOverlay .day-column-role')).display`),'none','duplicate role columns must be hidden on mobile');
  assert.equal(await mobile.evalJs(`document.querySelector('#dayEditorMobileSearch')===null`),true,'mobile full-day editor must not include member search');
  assert.equal(await mobile.evalJs(`getComputedStyle(document.querySelector('#adminCorrectionSaveTop')).display!=='none'&&getComputedStyle(document.querySelector('#adminCorrectionOverlay .day-editor-actions')).display==='none'`),true,'mobile Save must live in the header instead of overlaying the member list');
  assert.equal(await mobile.evalJs(`(()=>{const c=document.querySelector('#adminCorrectionClose').getBoundingClientRect(),s=document.querySelector('#adminCorrectionSaveTop').getBoundingClientRect();return c.right<=s.left+1&&Math.abs((c.top+c.bottom)-(s.top+s.bottom))<4})()`),true,'mobile Close must sit immediately left of Save in the header');
  assert.ok(Number(await mobile.evalJs(`document.querySelectorAll('#dayMemberPool .day-member-source-status').length`))>0,'mobile member rows must show current assignment status');
  assert.equal(await mobile.evalJs(`document.querySelector('#dayEditorQuickRoles').classList.contains('hidden')`),false,'mobile editor must show current assignments before member selection');
  assert.match(await mobile.evalJs(`document.querySelector('#dayEditorQuickSelected')?.textContent||''`),/Affectations actuelles/);
  assert.equal(await mobile.evalJs(`document.querySelectorAll('#dayEditorQuickRoles [data-quick-role] .quick-role-state').length`),5,'every quick role must show its current state');
  assert.ok((await mobile.evalJs(`document.querySelector('#dayEditorQuickRoles .quick-role-state')?.textContent||''`)).length>0);
  await mobile.evalJs(`document.querySelector('#dayMemberPool .day-member-source-item')?.click()`);await sleep(80);
  assert.equal(await mobile.evalJs(`document.querySelector('#dayEditorQuickRoles').classList.contains('hidden')`),false);
  assert.match(await mobile.evalJs(`document.querySelector('#dayEditorQuickSelected')?.textContent||''`),/choisissez une action/);
  assert.match(await mobile.evalJs(`document.querySelector('#dayEditorQuickRoles [data-quick-role] .quick-role-state')?.textContent||''`),/Libre|Actuel|Remplace|Indisponible|Ajouter/);
  assert.ok(Number(await mobile.evalJs(`parseFloat(getComputedStyle(document.querySelector('#dayEditorQuickRoles button')).minHeight)`))>=44);
  assert.equal(await mobile.evalJs(`getComputedStyle(document.querySelector('#dayEditorQuickRoles .day-editor-quick-buttons')).gridTemplateColumns.split(' ').length`),2,'mobile quick roles must avoid a horizontal button strip');
  assert.equal(await mobile.evalJs(`(()=>{const p=document.querySelector('#dayMemberPool'),seed=p.querySelector('.day-member-source-item');if(!seed)return false;for(let i=0;i<20;i++)p.append(seed.cloneNode(true));p.scrollTop=100;const save=document.querySelector('#adminCorrectionSaveTop').getBoundingClientRect(),pool=p.getBoundingClientRect();return p.scrollHeight>p.clientHeight&&p.scrollTop>0&&save.bottom<pool.top})()`),true,'mobile Modifier member list must scroll below the fixed header actions without Save overlapping it');
  await mobile.evalJs(`document.querySelector('#adminCorrectionClose').click()`);await sleep(40);
  assert.equal(await mobile.evalJs(`document.body.style.position`),'','closing the mobile editor must release the background page');
  assert.equal(await mobile.evalJs(`document.querySelector('#adminCorrectionOverlay').contains(document.activeElement)`),false);
  await mobile.close();

  const mobileLandscape=await newPage({mode:'mobile',width:780,height:360});
  assert.equal(await mobileLandscape.evalJs(`document.documentElement.dataset.uiMode`),'mobile');
  assert.equal(await mobileLandscape.evalJs(`document.documentElement.scrollWidth<=innerWidth+2`),true,'mobile landscape body must not overflow horizontally');
  assert.equal(await mobileLandscape.evalJs(`(()=>{const n=document.querySelector('.admin-tabs').getBoundingClientRect();return n.left>=0&&n.right<=innerWidth+1&&n.bottom<=innerHeight+1})()`),true,'mobile landscape nav must remain inside viewport');
  assert.ok(Number(await mobileLandscape.evalJs(`parseFloat(getComputedStyle(document.querySelector('.admin-tabs a')).minHeight)`))>=44);
  assert.equal(await mobileLandscape.evalJs(`getComputedStyle(document.querySelector('#adminRoot .admin-schedule-mobile')).gridTemplateColumns.split(' ').length`),2,'mobile landscape planning should use two card columns');
  await mobileLandscape.close();

  console.log('UI browser tests: PASS (desktop/tablet/mobile + visual geometry + landscape)');
} finally {
  try{cdp?.close()}catch{}
  await stopChromium(chrome);
  await fs.rm(tmp,{recursive:true,force:true,maxRetries:5,retryDelay:100});
}
