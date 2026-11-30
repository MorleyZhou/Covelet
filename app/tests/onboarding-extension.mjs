// Isolated unpacked-extension UI checks. All HTTPS responses are intercepted.
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import actions from './fixtures/onboarding-actions.mjs';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, writeFile, mkdir, realpath, rm } from 'node:fs/promises';
import path from 'node:path';
const root = fileURLToPath(new URL('..', import.meta.url));
const evidenceRoot = path.resolve(root, '..', 'output/playwright/covelet');
const browserName = process.env.COVELET_QA_BROWSER || '';
if (browserName && !['chrome', 'edge'].includes(browserName)) throw Error('COVELET_QA_BROWSER must be chrome or edge.');
const extension = path.join(root, 'dist/extension'), output = path.join(evidenceRoot, 'onboarding', browserName);
const profileRoot = path.join(evidenceRoot, 'profiles');
await mkdir(output, { recursive: true });
await mkdir(profileRoot, { recursive: true });
const scratchRoot = await realpath(profileRoot);
const profile = await mkdtemp(path.join(scratchRoot, 'onboarding-'));
const nativeBrowser = process.env.COVELET_NATIVE_BROWSER !== '0';
const extensionFlags = nativeBrowser ? ['--enable-unsafe-extension-debugging', '--edge-skip-compat-layer-relaunch'] : [`--disable-extensions-except=${extension}`, `--load-extension=${extension}`];
const chrome = spawn(process.env.COVELET_CHROMIUM || '/opt/ungoogled-chromium/chrome', ['--headless=new','--no-sandbox','--disable-dev-shm-usage','--disable-gpu','--disable-background-networking','--no-first-run','--lang=zh-CN',`--user-data-dir=${profile}`, '--remote-debugging-port=0', ...extensionFlags, 'about:blank'], { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
let launchError;
chrome.on('error', error => { launchError = error; });
const delay = ms => new Promise(r => setTimeout(r, ms));
let ws, requestBrowserClose;
try {
  let port;
  for (let i = 0; i < 100; i++) { if (launchError) throw launchError; try { port = (await readFile(path.join(profile, 'DevToolsActivePort'), 'utf8')).split('\n')[0]; break; } catch { await delay(100); } }
  const info = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json();
  ws = new WebSocket(info.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
  let serial = 0; const pending = new Map(), errors = [], handlers = new Map();
  ws.onmessage = event => { const data = JSON.parse(event.data); if (data.id) { const job = pending.get(data.id); if (!job) return; pending.delete(data.id); data.error ? job.reject(data.error) : job.resolve(data.result); } else { if (data.method === 'Runtime.exceptionThrown') errors.push(data.params.exceptionDetails); for (const fn of handlers.get(data.method) || []) Promise.resolve(fn(data.params, data.sessionId)).catch(error => errors.push(String(error))); } };
  const send = (method, params = {}, sessionId) => new Promise((resolve, reject) => { const id = ++serial; pending.set(id,{resolve,reject}); ws.send(JSON.stringify({id,method,params,...(sessionId?{sessionId}:{})})); });
  requestBrowserClose = () => ws.send(JSON.stringify({ id: ++serial, method: 'Browser.close' }));
  if (nativeBrowser) await send('Extensions.loadUnpacked', { path: await realpath(extension) });
  let extId, workerSessionId;
  for (let i = 0; i < 100 && !extId; i++) {
    const {targetInfos} = await send('Target.getTargets');
    // Chromium component extensions can also use background.js. Identify the
    // unpacked app by its manifest before navigating or granting test access.
    for (const worker of targetInfos.filter(t => t.type === 'service_worker' && t.url.startsWith('chrome-extension://') && t.url.endsWith('/background.js'))) {
      const {sessionId} = await send('Target.attachToTarget', {targetId: worker.targetId, flatten: true});
      try {
        const result = await send('Runtime.evaluate', {expression: "(() => { const manifest = chrome.runtime.getManifest(); return manifest.name === 'Covelet' && manifest.chrome_url_overrides?.newtab === 'newtab.html'; })()", returnByValue: true}, sessionId);
        if (result.result.value === true) { extId = new URL(worker.url).hostname; workerSessionId = sessionId; break; }
      } finally { if (sessionId !== workerSessionId) await send('Target.detachFromTarget', {sessionId}); }
    }
    if (!extId) await delay(100);
  }
  if (!extId) throw Error('Extension did not load');
  const {targetId} = await send('Target.createTarget',{url:'about:blank'});
  const {sessionId} = await send('Target.attachToTarget',{targetId,flatten:true});
  await send('Runtime.enable',{},sessionId);
  await send('Page.enable',{},sessionId);
  await send('Emulation.setDeviceMetricsOverride',{width:1100,height:850,deviceScaleFactor:1,mobile:false},sessionId);
  const evaluate = async expression => { const r = await send('Runtime.evaluate',{expression,awaitPromise:true,returnByValue:true,userGesture:true},sessionId); if (r.exceptionDetails) throw Error(JSON.stringify(r.exceptionDetails)); return r.result.value; };

  const args = {evaluate,on:(method,fn)=>handlers.set(method,[...(handlers.get(method)||[]),fn]),send:(m,p,sourceSessionId=sessionId)=>send(m,p,sourceSessionId),workerSessionId,delay,writeFile,extId,output};
  await actions(args);
  assert.deepEqual(errors, [], "no page runtime or fixture handler exceptions");
  console.log(`Unpacked layout and storage-form checks passed. Evidence: ${output}`);
  const screenshot = await send('Page.captureScreenshot',{format:'png'},sessionId);
  await writeFile(path.join(output, 'final.png'),Buffer.from(screenshot.data,'base64'));
} finally {
  try { requestBrowserClose?.(); } catch { /* The browser may have exited already. */ }
  for (let attempt = 0; attempt < 30 && chrome.pid && chrome.exitCode === null; attempt++) await delay(100);
  ws?.close();
  if (chrome.pid && chrome.exitCode === null) { const closed = new Promise(resolve => chrome.once('exit', resolve)); chrome.kill('SIGTERM'); await closed; }
  const target = await realpath(profile);
  if (path.dirname(target) !== scratchRoot || !path.basename(target).startsWith('onboarding-')) throw Error('Unsafe browser profile cleanup target.');
  await rm(target, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
