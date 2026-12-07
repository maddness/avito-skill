import './isolate-state.mjs';
import test from 'node:test';import assert from 'node:assert/strict';import fs from 'node:fs/promises';import path from 'node:path';import os from 'node:os';
import {authLogin} from '../scripts/lib/auth.mjs';import {writeJson} from '../scripts/lib/storage.mjs';import {saveVerifiedSession,loadSession,sessionFile} from '../scripts/lib/session.mjs';import {validateVerificationURL} from '../scripts/lib/auth-observer.mjs';import {createAuthUI} from '../scripts/lib/auth-ui.mjs';import {loopbackURL} from '../scripts/lib/auth-browser.mjs';
const secret='SYNTHETIC_COOKIE_VALUE_NEVER_PRINT_123',response=id=>new Response(JSON.stringify({status:'ok',result:{profiles:[{profileId:Number(id),isCurrent:true,name:'Fixture'}]}}));
const state=()=>({schema_version:1,binding_id:'binding',profile_id:'9',cookies:[{name:'auth',value:'old-fixture-value',domain:'.avito.ru',path:'/',expires:-1}]});
async function dir(){return fs.mkdtemp(path.join(os.tmpdir(),'avito-auth-'));}
function harness(sequence,{httpProfile='9',httpStatus=200,cancelAt=100}={}){let index=0,time=0,closed=false,identityCalls=0,uiInput;const events=[],actions=[];const current=()=>sequence[Math.min(index,sequence.length-1)];const browser={contexts:new Map(),activate:async()=>{},disconnect:async()=>{closed=true;},evaluate:async fn=>{if(fn.name==='observeAuthDOM')return {is_avito:true,stage:current().stage??'page',video_step:current().step??0,consent_required:!!current().consent,has_transfer:!!current().transfer,verification_urls:current().link?[current().link]:[]};if(fn.name==='authAction'){actions.push(current().stage);return {clicked:true};}},identity:async()=>{identityCalls++;return {status:current().authenticated?200:401,profiles:current().authenticated?[{id:'9',name:'Fixture',is_current:true}]:[]};},cookies:async()=>[{name:'auth',value:secret,domain:'.avito.ru',path:'/',expires:-1}]};const deps={emit:e=>events.push(e),browserFactory:async()=>browser,uiFactory:async o=>{uiInput=o;return {url:'http://127.0.0.1:1/',close:async()=>{}};},now:()=>time,sleep:async ms=>{time+=ms;if(ms===1200||ms===3000){index++;if(index===cancelAt)await uiInput.onAction({action:'cancel'});}},fetchImpl:async()=>httpStatus===200?response(httpProfile):new Response('{}',{status:httpStatus})};return {deps,events,actions,get closed(){return closed;},get identityCalls(){return identityCalls;}};}
test('manual login stages reach ready only after UI and fresh HTTP access',async()=>{const d=await dir();try{const h=harness([{stage:'credentials'},{stage:'sms'},{stage:'captcha'},{stage:'video',link:'https://www.avito.ru/verification/fixture?token=secret'},{stage:'page',authenticated:true}]);const result=await authLogin(d,{'timeout-seconds':'30'},h.deps);assert.equal(result.verified,true);assert.equal(result.profile_id,'9');assert.equal(h.closed,true);assert.equal(JSON.stringify(h.events).includes(secret),false);assert.equal(JSON.stringify(h.events).includes('token='),false);assert.equal((await loadSession(d)).cookies[0].value,secret);assert.equal((await fs.stat(path.join(d,'session.json'))).mode&0o777,0o600);assert.equal((await fs.readFile(path.join(d,'auth-status.json'),'utf8')).includes('token='),false);}finally{await fs.rm(d,{recursive:true,force:true});}});
test('force-login requires guest observation before accepting an existing login',async()=>{const d=await dir();try{await writeJson(path.join(d,'session.json'),state());const h=harness([{authenticated:true},{authenticated:true},{stage:'credentials'},{stage:'credentials'},{stage:'credentials'},{stage:'credentials'},{stage:'credentials'},{stage:'page',authenticated:true},{stage:'page',authenticated:true},{stage:'page',authenticated:true},{stage:'page',authenticated:true},{stage:'page',authenticated:true},{stage:'page',authenticated:true}]);const r=await authLogin(d,{'force-login':'true','timeout-seconds':'60'},h.deps);assert.equal(r.fresh_login_observed,true);assert(h.events.some(e=>e.stage==='signout'));assert.equal((await loadSession(d)).binding_id,'binding');}finally{await fs.rm(d,{recursive:true,force:true});}});
test('profile API success while captcha remains visible does not save',async()=>{const d=await dir();try{await writeJson(path.join(d,'session.json'),state());const before=await fs.readFile(path.join(d,'session.json'));const h=harness([{stage:'credentials'},{stage:'captcha',authenticated:true}],{cancelAt:8});await assert.rejects(authLogin(d,{'force-login':'true','timeout-seconds':'30'},h.deps),{code:'AUTH_CANCELLED'});assert.deepEqual(await fs.readFile(path.join(d,'session.json')),before);assert.equal(h.closed,true);}finally{await fs.rm(d,{recursive:true,force:true});}});
test('HTTP verification failure preserves prior credential bytes',async()=>{const d=await dir();try{await writeJson(path.join(d,'session.json'),state());const before=await fs.readFile(path.join(d,'session.json'));const h=harness([{stage:'credentials'},{stage:'page',authenticated:true}],{httpStatus:403,cancelAt:12});await assert.rejects(authLogin(d,{'force-login':'true','timeout-seconds':'60'},h.deps));assert.deepEqual(await fs.readFile(path.join(d,'session.json')),before);assert(h.events.some(e=>e.stage==='challenge'));}finally{await fs.rm(d,{recursive:true,force:true});}});
test('wrong profile import cannot replace working bundle',async()=>{const d=await dir();try{await writeJson(path.join(d,'session.json'),state());const before=await fs.readFile(path.join(d,'session.json'));await assert.rejects(saveVerifiedSession({profile_id:'10',cookies:state().cookies},d,{fetchImpl:async()=>response('10')}),{code:'STATE_BOUND_TO_ANOTHER_PROFILE'});assert.deepEqual(await fs.readFile(path.join(d,'session.json')),before);}finally{await fs.rm(d,{recursive:true,force:true});}});
test('only exact loopback CDP and HTTPS Avito verification links are accepted',()=>{assert.equal(loopbackURL('http://127.0.0.1:9000').port,'9000');for(const u of ['http://evil.invalid:9','http://127.0.0.1.evil.invalid:9','http://me:secret@127.0.0.1:9'])assert.throws(()=>loopbackURL(u));for(const u of ['javascript:alert(1)','https://avito.ru.evil.invalid/x','https://www.avito.ru/','https://u:p@www.avito.ru/x'])assert.equal(validateVerificationURL(u),null);assert.equal(validateVerificationURL('https://www.avito.ru/verification/abc?token=xyz'),'https://www.avito.ru/verification/abc?token=xyz');});
test('private UI requires the per-run link for state and actions', async () => {
  let writes = 0;
  const verificationURL = 'https://www.avito.ru/verify/fixture-secret';
  const ui = await createAuthUI({
    getState: () => ({stage: 'video', verification_url: verificationURL}),
    onAction: async () => { writes++; },
  });
  const url = new URL(ui.url);
  const token = url.hash.slice(1);
  try {
    assert.match(token, /^[a-f0-9]{64}$/);
    const html = await (await fetch(url.origin)).text();
    assert(!html.includes(verificationURL));
    assert(!html.includes(token));

    const stateURL = new URL('/api/state', url);
    for (const headers of [{}, {'x-avito-auth': 'invalid'}]) {
      const response = await fetch(stateURL, {headers});
      assert.equal(response.status, 403);
      assert(!(await response.text()).includes(verificationURL));
    }
    const state = await fetch(stateURL, {headers: {'x-avito-auth': token}});
    assert.equal(state.headers.get('cache-control'), 'no-store');
    assert.equal((await state.json()).verification_url, verificationURL);

    const act = headers => fetch(new URL('/api/action', url), {
      method: 'POST',
      headers: {'content-type': 'application/json', ...headers},
      body: '{"action":"cancel"}',
    });
    assert.equal((await act({origin: url.origin})).status, 403);
    assert.equal((await act({origin: 'https://evil.invalid', 'x-avito-auth': token})).status, 403);
    assert.equal((await act({origin: url.origin, 'x-avito-auth': token})).status, 200);
    assert.equal(writes, 1);
  } finally {
    await ui.close();
  }
});
test('session file environment is a path, not a credential literal',()=>{const old=process.env.AVITO_SESSION_FILE;try{process.env.AVITO_SESSION_FILE='relative.json';assert.throws(()=>sessionFile('/tmp'),/SESSION_PATH_ABSOLUTE_REQUIRED/);process.env.AVITO_SESSION_FILE='/tmp/private-session.json';assert.equal(sessionFile('/other'),'/tmp/private-session.json');}finally{if(old===undefined)delete process.env.AVITO_SESSION_FILE;else process.env.AVITO_SESSION_FILE=old;}});
