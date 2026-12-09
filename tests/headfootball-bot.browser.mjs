// Real Chrome, production entry/components/physics. API responses are isolated
// fixtures: this is UI acceptance, not hosted Supabase or physical GPS proof.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import {spawn,spawnSync} from 'node:child_process';
import {controlsRegression} from './helpers/football-controls.browser.mjs';
const repo=process.cwd(),root=fs.mkdtempSync(path.join(os.tmpdir(),'arada-bot-browser-')),app=path.join(root,'app-fixture');
const probe=net.createServer();await new Promise(ok=>probe.listen(0,'127.0.0.1',ok));const port=probe.address().port;await new Promise(ok=>probe.close(ok));
const origin='http://127.0.0.1:'+port,env=Object.fromEntries(Object.entries(process.env).filter(([k])=>!/^(PG|SUPABASE|DATABASE_URL|NEXT_PUBLIC_|HEADFOOTBALL|ECONOMY|PLAYER_)/i.test(k)));
const controlsOnly=process.argv.includes('--controls-only'),useWebkit=process.argv.includes('--webkit');
Object.assign(env,{NEXT_TELEMETRY_DISABLED:'1',NEXT_PUBLIC_SUPABASE_URL:origin,NEXT_PUBLIC_SUPABASE_ANON_KEY:'isolated-unused-public-key'});
let server,log='',browsers=[];
try{
 fs.mkdirSync(app,{recursive:true});for(const dir of ['components','lib','config'])fs.cpSync(path.join(repo,dir),path.join(app,dir),{recursive:true});
 fs.symlinkSync(path.join(repo,'node_modules'),path.join(app,'node_modules'),'junction');for(const f of ['package.json','tsconfig.json'])fs.copyFileSync(path.join(repo,f),path.join(app,f));
 fs.mkdirSync(path.join(app,'app/fixture_cafe/headfootball'),{recursive:true});
 fs.writeFileSync(path.join(app,'app/layout.tsx'),'export default function Layout({children}:{children:React.ReactNode}){return <html lang="tr"><body style={{margin:0}}>{children}</body></html>}');
 fs.writeFileSync(path.join(app,'app/fixture_cafe/headfootball/page.tsx'),"import {HeadFootballEntry} from '@/components/HeadFootballGame';export default function Page(){return <HeadFootballEntry tenantId=\"fixture_cafe\"/>}");
 fs.writeFileSync(path.join(app,'next.config.ts'),'export default {devIndicators:false}');
 server=spawn(process.execPath,[path.join(repo,'node_modules/next/dist/bin/next'),'dev','--webpack','--hostname','127.0.0.1','--port',String(port)],{cwd:app,env,windowsHide:true,stdio:['ignore','pipe','pipe']});
 server.stdout.on('data',d=>log+=d);server.stderr.on('data',d=>log+=d);
 for(let i=0;i<100&&!log.includes('Ready in');i++){if(server.exitCode!==null)throw Error('ISOLATED_NEXT_START_FAILED');await new Promise(ok=>setTimeout(ok,400));}assert.ok(log.includes('Ready in'));
 const {chromium,webkit}=await import('file:///C:/Users/bunya/AppData/Local/npm-cache/_npx/e41f203b7505f1fb/node_modules/playwright/index.mjs');
 async function fixture(profile=''){
  const browser=await (useWebkit?webkit.launch({headless:true}):chromium.launch({executablePath:'C:/Program Files/Google/Chrome/Application/chrome.exe',headless:true}));browsers.push(browser);
  const context=await browser.newContext({viewport:{width:844,height:390},isMobile:true,hasTouch:true});
  const metrics={external:0,sockets:0,roomRequests:0,economy:0,errors:[],access:0},access={reason:null};
  await context.route('**/*',async route=>{
   const req=route.request(),u=new URL(req.url());if(u.origin!==origin){metrics.external++;return route.abort();}
   if(u.pathname==='/api/guest/session')return route.fulfill({json:{ok:true,guestId:'fixture-guest',table:{sessionId:'fixture',tableId:'fixture-table',tableName:'Fixture',venueId:'fixture-venue',venueVerified:false}}});
   if(u.pathname==='/api/headfootball/access'){metrics.access++;return route.fulfill({status:access.reason?403:200,json:access.reason?{ok:false,reason:access.reason}:{ok:true,venueSlug:'fixture_cafe',rewardsEnabled:false}});}
   if(u.pathname==='/api/player/account')return route.fulfill({json:{ok:true,account:{display_name:profile}}});
   if(u.pathname==='/api/headfootball/rooms'){metrics.roomRequests++;return route.fulfill({status:403,json:{ok:false,reason:'football-verification-required'}});}
   if(u.pathname.startsWith('/api/economy/')){metrics.economy++;return route.abort();}
   return route.continue();
  });
  await context.addInitScript(()=>{
   window.fixtureDrawing={points:[],min:[1000,1000],max:[0,0],botAir:false,frames:0};
   const p=CanvasRenderingContext2D.prototype,fill=p.fillRect,translate=p.translate;
   p.fillRect=function(x,y,w,h){if(x===0&&y===0&&w===1000&&h===500){window.fixtureDrawing.points=[];window.fixtureDrawing.frames++;}return fill.call(this,x,y,w,h)};
   p.translate=function(x,y){if(y>0){const d=window.fixtureDrawing,i=d.points.length;d.points.push([x,y]);if(i<2){d.min[i]=Math.min(d.min[i],x);d.max[i]=Math.max(d.max[i],x);if(i===1&&y<345)d.botAir=true;}}return translate.call(this,x,y)};
  });
  const page=await context.newPage();page.on('pageerror',e=>metrics.errors.push(e.message));page.on('websocket',ws=>{if(!new URL(ws.url()).pathname.startsWith('/_next/'))metrics.sockets++;});
  await page.goto(origin+'/fixture_cafe/headfootball');await page.getByRole('button',{name:'Bota Karşı Oyna',exact:true}).waitFor();return{browser,context,page,metrics,access};
 }
 const jobs=[];
 for(const [level,label]of (controlsOnly?[['easy','Kolay']]:[['easy','Kolay'],['medium','Orta'],['hard','Zor']])){
  const f=await fixture(level==='medium'?'Fixture Kaptan':'');jobs.push((async()=>{
   const {page,context,metrics}=f;await page.getByRole('button',{name:'Bota Karşı Oyna',exact:true}).click();
   const input=page.getByLabel('Oyuncu adın');await input.waitFor();
   if(level==='medium'){await page.waitForFunction(()=>document.querySelector('input')?.value==='Fixture Kaptan');assert.equal(await input.getAttribute('readonly'),'');}else await input.fill('Fixture '+label);
   await page.getByRole('button',{name:label,exact:true}).click();await page.getByRole('button',{name:'Maçı başlat',exact:true}).click();
   await page.getByLabel('Başlangıç geri sayımı').waitFor();await page.waitForFunction(()=>document.querySelector('[aria-label="Kalan süre"]')?.textContent==='00:59',{timeout:15000});
   if(controlsOnly){const result=await controlsRegression(page,context,{webkit:useWebkit});assert.deepEqual(metrics.errors,[]);assert.equal(metrics.roomRequests,0);assert.equal(metrics.economy,0);assert.equal(metrics.sockets,0);await page.screenshot({path:path.join(root,'controls.png')});await page.getByRole('button',{name:'Oyun moduna dön',exact:true}).first().click();assert.equal(await page.evaluate(()=>document.body.style.overflow),'');return{mode:'bot',engine:useWebkit?'WebKit':'Chrome',...result}}
   const session=await context.newCDPSession(page),right=await page.getByRole('button',{name:'Sağa',exact:true}).boundingBox(),jump=await page.getByRole('button',{name:'Zıpla',exact:true}).boundingBox();
   const touches=[{x:right.x+right.width/2,y:right.y+right.height/2,id:1},{x:jump.x+jump.width/2,y:jump.y+jump.height/2,id:2}];
   await session.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:touches});await page.waitForTimeout(500);assert.equal(await page.locator('button[aria-pressed="true"]').count(),2);await session.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});
   await page.locator('canvas').focus();await page.keyboard.down('KeyF');await page.waitForTimeout(500);await page.keyboard.up('KeyF');
   await page.waitForTimeout(1500);await page.screenshot({path:path.join(root,level+'.png')});
   await page.getByRole('region',{name:'Maç sonucu'}).waitFor({timeout:110000});
   assert.equal(await page.getByLabel('Kalan süre').textContent(),'00:00');const scores=[Number(await page.getByLabel('Nane skoru').textContent()),Number(await page.getByLabel('Mercan skoru').textContent())];
   const drawing=await page.evaluate(()=>window.fixtureDrawing);assert.ok(drawing.max[0]-drawing.min[0]>30);assert.ok(drawing.max[1]-drawing.min[1]>50);assert.ok(drawing.botAir);assert.ok(scores[0]+scores[1]>0);
   await page.getByRole('button',{name:'Rövanş',exact:true}).click();await page.getByLabel('Başlangıç geri sayımı').waitFor();assert.equal(await page.getByLabel('Nane skoru').textContent(),'0');assert.equal(await page.getByLabel('Mercan skoru').textContent(),'0');assert.equal(await page.getByLabel('Kalan süre').textContent(),'01:00');
   await page.setViewportSize({width:390,height:844});await page.getByText('Sahayı yan çevir.',{exact:true}).waitFor();await page.waitForTimeout(500);const clock=await page.getByLabel('Kalan süre').textContent();await page.waitForTimeout(1300);assert.equal(await page.getByLabel('Kalan süre').textContent(),clock);
   assert.deepEqual(metrics.errors,[]);assert.equal(metrics.external,0);assert.equal(metrics.sockets,0);assert.equal(metrics.roomRequests,0);assert.equal(metrics.economy,0);assert.ok(metrics.access>=2);
   await page.setViewportSize({width:844,height:390});await page.getByRole('button',{name:'Oyun moduna dön',exact:true}).first().click();await page.getByRole('button',{name:'Online Oyna',exact:true}).waitFor();
   return{level,result:'PASS',scores,botMoved:true,multiTouch:true,full60SecondMatch:true,rematch:true,portraitPause:true,network:{realtimeSockets:metrics.sockets,roomRequests:metrics.roomRequests,economyRequests:metrics.economy,externalRequests:metrics.external}};
  })());
 }
 const results=await Promise.all(jobs);
 if(controlsOnly){console.log(JSON.stringify({environment:'isolated API fixtures',results,screenshots:root,realIphone:'TODO'}));}else{
 const gate=await fixture();
 for(const reason of ['module-disabled','game-disabled','venue-mismatch']){gate.access.reason=reason;await gate.page.reload();await gate.page.getByRole('button',{name:'Tekrar dene',exact:true}).waitFor();assert.equal(await gate.page.getByRole('button',{name:'Bota Karşı Oyna',exact:true}).count(),0);}
 gate.access.reason=null;await gate.page.reload();await gate.page.getByRole('button',{name:'Online Oyna',exact:true}).click();await gate.page.getByRole('button',{name:'Konumumu doğrula',exact:true}).waitFor();assert.equal(gate.metrics.sockets,0);
 console.log(JSON.stringify({environment:'real Chrome / isolated API fixtures',results,gateDenials:['module-disabled','game-disabled','venue-mismatch'],onlineStillRequiresVerification:true,screenshots:root,physicalPhoneGps:'TODO'}));
 }
}finally{
 for(const browser of browsers)await browser.close();
 if(server?.pid&&server.exitCode===null)spawnSync('taskkill',['/PID',String(server.pid),'/T','/F'],{windowsHide:true,stdio:'ignore'});
}
