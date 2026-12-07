import fs from 'node:fs/promises';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {StringDecoder} from 'node:string_decoder';
import {AvitoError} from './errors.mjs';
import {ensurePrivateDir} from './storage.mjs';

export function loopbackURL(value,protocols=['http:']) {
  let u;try {u=new URL(value);}catch {throw new AvitoError('CDP_URL_INVALID');}
  if(!protocols.includes(u.protocol)||!['127.0.0.1','localhost','[::1]'].includes(u.hostname)||u.username||u.password||u.search||u.hash)throw new AvitoError('CDP_LOOPBACK_REQUIRED');
  return u;
}
export class CDP {
  constructor(socket){this.socket=socket;this.seq=0;this.pending=new Map();this.detached=new Set();this.listeners=new Set();socket.addEventListener('message',e=>{let d;try{d=JSON.parse(e.data);}catch{return;}if(d.method==='Target.detachedFromTarget'){const sid=d.params?.sessionId;this.detached.add(sid);for(const[id,p]of this.pending)if(p.sessionId===sid){this.pending.delete(id);clearTimeout(p.timer);p.reject(new AvitoError('BROWSER_DISCONNECTED'));}}if(d.id){const p=this.pending.get(d.id);if(!p)return;this.pending.delete(d.id);clearTimeout(p.timer);if(d.error)p.reject(new AvitoError(/session.*not found|no session|target closed|target.*closed/i.test(d.error.message||'')?'BROWSER_DISCONNECTED':'BROWSER_COMMAND_FAILED'));else p.resolve(d.result??{});}else for(const f of this.listeners)f(d);});socket.addEventListener('close',()=>{for(const p of this.pending.values()){clearTimeout(p.timer);p.reject(new AvitoError('BROWSER_DISCONNECTED'));}this.pending.clear();});}
  static async connect(endpoint){const base=loopbackURL(endpoint);let d;try{const r=await fetch(new URL('/json/version',base),{signal:AbortSignal.timeout(5000),redirect:'error'});d=await r.json();}catch{throw new AvitoError('BROWSER_CONNECTION_FAILED');}const ws=loopbackURL(d.webSocketDebuggerUrl,['ws:']);if(ws.port!==base.port)throw new AvitoError('CDP_ENDPOINT_MISMATCH');const socket=new WebSocket(ws);await new Promise((resolve,reject)=>{const timer=setTimeout(()=>{socket.close();reject(new AvitoError('BROWSER_CONNECTION_FAILED'));},5000);socket.addEventListener('open',()=>{clearTimeout(timer);resolve();},{once:true});socket.addEventListener('error',()=>{clearTimeout(timer);reject(new AvitoError('BROWSER_CONNECTION_FAILED'));},{once:true});});return new CDP(socket);}
  send(method,params={},sessionId){if(sessionId&&this.detached.has(sessionId))return Promise.reject(new AvitoError('BROWSER_DISCONNECTED'));return new Promise((resolve,reject)=>{const id=++this.seq,timer=setTimeout(()=>{this.pending.delete(id);reject(new AvitoError('BROWSER_COMMAND_TIMEOUT'));},10000);this.pending.set(id,{resolve,reject,timer,sessionId});try{this.socket.send(JSON.stringify({id,method,params,...sessionId?{sessionId}:{}}));}catch{clearTimeout(timer);this.pending.delete(id);reject(new AvitoError('BROWSER_DISCONNECTED'));}});}
  close(){this.socket.close();}
}

class PipeSocket extends EventTarget {
  constructor(writer, reader) {
    super();
    this.writer = writer;
    this.reader = reader;
    const decoder = new StringDecoder('utf8');
    let pending = '';
    reader.on('data', chunk => {
      pending += decoder.write(chunk);
      let end;
      while ((end = pending.indexOf('\0')) !== -1) {
        const data = pending.slice(0, end);
        pending = pending.slice(end + 1);
        this.dispatchEvent(new MessageEvent('message', {data}));
      }
    });
    reader.once('close', () => this.close());
    reader.on('error', () => this.close());
    writer.on('error', () => this.close());
  }
  send(data) {
    if (this.closed) throw new AvitoError('BROWSER_DISCONNECTED');
    this.writer.write(data + '\0');
  }
  close() {
    if (this.closed) return;
    this.closed = true;
    this.writer.destroy();
    this.reader.destroy();
    this.dispatchEvent(new Event('close'));
  }
}

export async function findChrome(explicit){const candidates=explicit?[explicit]:[process.env.AVITO_CHROME_PATH,process.platform==='darwin'?'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome':null,process.platform==='win32'?path.join(process.env.PROGRAMFILES||'C:\\Program Files','Google/Chrome/Application/chrome.exe'):null,'/usr/bin/google-chrome','/usr/bin/google-chrome-stable','/usr/bin/chromium','/usr/bin/chromium-browser'];for(const p of candidates.filter(Boolean)){try{await fs.access(p,fs.constants.X_OK);return p;}catch{}}throw new AvitoError('CHROME_NOT_FOUND',{remediation:'Install Chrome or pass --browser-path to its executable.'});}
export async function launchChrome(stateDir, {browserPath, noSandbox = false} = {}) {
  if (process.platform === 'linux' && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY) {
    throw new AvitoError('BROWSER_DISPLAY_REQUIRED', {
      remediation: 'Use a desktop session, or explicitly attach a browser with --cdp-url and --page-id.',
    });
  }
  const executable = await findChrome(browserPath);
  const profile = path.join(stateDir, 'browser-profile');
  await ensurePrivateDir(profile);
  const child = spawn(executable, [
    `--user-data-dir=${profile}`, '--remote-debugging-pipe',
    '--no-first-run', '--no-default-browser-check', '--hide-crash-restore-bubble',
    '--disable-background-networking', '--disable-sync', '--disable-extensions',
    ...(noSandbox ? ['--no-sandbox'] : []), 'https://www.avito.ru/',
  ], {stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe']});
  const socket = new PipeSocket(child.stdio[3], child.stdio[4]);
  child.once('error', () => socket.close());
  child.unref();
  const cdp = new CDP(socket);
  try {
    await cdp.send('Browser.getVersion');
    return cdp;
  } catch {
    cdp.close();
    throw new AvitoError('CHROME_START_FAILED', {
      remediation: 'Если прежнее окно Chrome с этим профилем ещё открыто, закройте его и повторите вход с тем же каталогом состояния (--state-dir). Не удаляйте профиль.',
    });
  }
}
export function isAvitoLinkContext(context) {
  return context?.auxData?.isDefault === true && typeof context.origin === 'string'
    && /^https:\/\/(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)*avito\.ru$/.test(context.origin);
}

export class AuthBrowser {
  static async open(stateDir,options={}){const cdp=options.cdpURL?await CDP.connect(options.cdpURL):await launchChrome(stateDir,options);try{let target;if(options.pageId){target=(await cdp.send('Target.getTargets')).targetInfos.find(t=>t.targetId===options.pageId&&t.type==='page');if(!target)throw new AvitoError('BROWSER_PAGE_NOT_FOUND');const u=new URL(target.url);if(u.origin!=='https://www.avito.ru')throw new AvitoError('AVITO_PAGE_REQUIRED');}else if(options.cdpURL)throw new AvitoError('BROWSER_PAGE_REQUIRED',{remediation:'Explicit attachment requires --page-id; do not attach an arbitrary tab.'});else{const pages=(await cdp.send('Target.getTargets')).targetInfos.filter(t=>t.type==='page'&&t.url.startsWith('https://www.avito.ru/'));target=pages[0];if(!target){const t=await cdp.send('Target.createTarget',{url:'https://www.avito.ru/'});target={targetId:t.targetId};}}const {sessionId}=await cdp.send('Target.attachToTarget',{targetId:target.targetId,flatten:true});const browser=new AuthBrowser(cdp,sessionId,target.targetId,!options.cdpURL);browser.browserContextId=target.browserContextId;await cdp.send('Page.enable',{},sessionId);await cdp.send('Runtime.enable',{},sessionId);return browser;}catch(e){cdp.close();throw e;}}
  constructor(cdp, sessionId, targetId, owned) {
    Object.assign(this, {cdp, sessionId, targetId, owned});
    this.contexts = new Map();
    this.lastCopy = null;
    this.listener = ({method, params, sessionId: eventSessionId}) => {
      if (method === 'Target.detachedFromTarget' && params?.sessionId === this.sessionId) this.disconnected = true;
      if (method === 'Target.targetDestroyed' && params?.targetId === this.targetId) this.disconnected = true;
      if (eventSessionId !== this.sessionId) return;
      if (method === 'Runtime.executionContextCreated') this.contexts.set(params.context.id, params.context);
      if (method === 'Runtime.executionContextDestroyed') this.contexts.delete(params.executionContextId);
      if (method === 'Runtime.executionContextsCleared') this.contexts.clear();
      if (method !== 'Runtime.bindingCalled' || params?.name !== '__avitoAuthLink') return;
      // Use Chrome's context metadata, not anything asserted by the page payload.
      if (!isAvitoLinkContext(this.contexts.get(params.executionContextId))) return;
      try {
        const {url} = JSON.parse(params.payload);
        if (typeof url === 'string') this.lastCopy = url;
      } catch {}
    };
    cdp.listeners.add(this.listener);
  }
  async evaluate(fn,args=[],contextId){if(this.disconnected)throw new AvitoError('BROWSER_DISCONNECTED');const d=await this.cdp.send('Runtime.evaluate',{expression:`(${fn.toString()})(...${JSON.stringify(args)})`,returnByValue:true,awaitPromise:true,userGesture:false,...contextId?{contextId}:{}},this.sessionId);if(d.exceptionDetails)throw new AvitoError('BROWSER_OBSERVATION_FAILED');return d.result?.value;}
  async identity(){return this.evaluate(async()=>{if(location.origin!=='https://www.avito.ru')return {status:0,profiles:[]};try{const r=await fetch('/web/1/profiles/list?limit=3&withEntities=true',{credentials:'include',redirect:'error'});if(r.status!==200)return {status:r.status,profiles:[]};const d=await r.json();return {status:r.status,profiles:(d.result?.profiles??[]).map(p=>({id:String(p.profileId),name:p.name,is_current:p.isCurrent===true})),count:d.result?.count};}catch{return {status:0,profiles:[]};}});}
  async cookies(){const urls=['https://www.avito.ru/','https://www.avito.ru/web/1/profiles/list','https://www.avito.ru/web/2/','https://www.avito.ru/web/3/','https://www.avito.ru/web/4/','https://www.avito.ru/item-add/load/v2','https://www.avito.ru/item-edit/load/v2','https://www.avito.ru/js/v2/geo/position'];const d=await this.cdp.send('Network.getCookies',{urls},this.sessionId);return d.cookies.filter(c=>{const host=String(c.domain||'').replace(/^\./,'');return host==='avito.ru'||host.endsWith('.avito.ru');});}
  async activate(){await this.cdp.send('Target.activateTarget',{targetId:this.targetId});}
  async disconnect() {
    this.cdp.listeners.delete(this.listener);
    try {
      if (this.owned) await this.cdp.send('Browser.close');
      else await this.cdp.send('Target.detachFromTarget', {sessionId: this.sessionId});
    } catch {}
    this.cdp.close();
  }
}
