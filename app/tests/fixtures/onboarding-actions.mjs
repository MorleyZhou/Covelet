import assert from 'node:assert/strict';
import { polishScreens } from './polish-screens.mjs';
export default async ({ evaluate, send, delay, on, writeFile, extId, output, workerSessionId }) => {
  const requests = [], objects = new Map(); let authFailure = false, failWrites = false;
  on('Fetch.requestPaused', async ({requestId,request,networkId}, sourceSessionId) => {
    let responseCode = 503, body = '', contentType = 'text/plain';
    if (request.url.startsWith('https://www.bing.com/covelet-setup-fixture/')) {
      requests.push({method:request.method,url:request.url});
      const url = new URL(request.url);
      if (authFailure) { responseCode=401; body='PRIVATE-RESPONSE-MUST-NOT-LEAK'; }
      else if (request.method === 'PROPFIND') {
        responseCode=207; contentType='application/xml';
        const item = (href, length) => `<d:response><d:href>${href}</d:href><d:propstat><d:prop><d:resourcetype>${length===undefined?'<d:collection/>':''}</d:resourcetype>${length===undefined?'':`<d:getcontentlength>${length}</d:getcontentlength>`}</d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>`;
        body = `<?xml version="1.0"?><d:multistatus xmlns:d="DAV:">${item(url.href)}${Object.entries(request.headers).some(([key,value])=>key.toLowerCase()==='depth'&&value==='1')?[...objects].filter(([href])=>href.startsWith(url.href)&&!href.slice(url.href.length).includes('/')).map(([href, bytes])=>item(href,bytes.length)).join(''):''}</d:multistatus>`;
      } else if (request.method === 'MKCOL') responseCode=201;
      else if (request.method === 'GET') { responseCode=objects.has(url.href)?200:404; body=objects.get(url.href)||''; contentType='application/json'; }
      else if (request.method === 'PUT') {
        if(failWrites) responseCode=403;
        else { responseCode=201; let payload=request.postData; if(payload===undefined) payload=(await send('Network.getRequestPostData',{requestId:networkId},sourceSessionId)).postData; objects.set(url.href,Buffer.from(payload)); }
      }
    }
    await send('Fetch.fulfillRequest',{requestId,responseCode,responseHeaders:[{name:'Content-Type',value:contentType}],body:Buffer.from(body).toString('base64')},sourceSessionId);
  });
  // Connection tests run in the tab, while the service worker owns writes.
  for (const sourceSessionId of [undefined, workerSessionId]) {
    await send('Fetch.enable',{patterns:[{urlPattern:'http://*'},{urlPattern:'https://*'}]},sourceSessionId);
    await send('Network.enable',{},sourceSessionId);
  }
  await send('Page.addScriptToEvaluateOnNewDocument',{source:"chrome.i18n.getUILanguage = () => 'zh-CN';"});
  await send('Page.navigate',{url:`chrome-extension://${extId}/newtab.html`});
  const wait = async (expression, label, timeout=15000) => { for(let elapsed=0;elapsed<timeout;elapsed+=100){if(await evaluate(expression))return;await delay(100);}throw Error('Timed out: '+label+'\n'+await evaluate('document.body.innerText')); };
  const click = async text => { await evaluate(`(() => { const b=[...document.querySelectorAll('button')].find(b=>b.innerText.trim()===${JSON.stringify(text)}); if (!b || b.disabled) throw Error('Missing/disabled button '+${JSON.stringify(text)}); b.dispatchEvent(new MouseEvent('mousedown',{bubbles:true,button:0})); b.click(); })()`); await delay(150); };
  const chooseStorage = async label => {
    await evaluate(`(() => { const select=document.querySelector('.cloud-provider-select'); const option=[...(select?.options||[])].find(option=>option.textContent.trim()===${JSON.stringify(label)}); if(!select||select.disabled||!option)throw Error('Missing/disabled storage dropdown option'); select.value=option.value; select.dispatchEvent(new Event('change',{bubbles:true})); })()`);
    await delay(100);
  };
  const fill = async (label,value) => { await evaluate(`(() => {const el=[...document.querySelectorAll('label')].find(l=>l.textContent.trim()===${JSON.stringify(label)})?.querySelector('input'); if (!el) throw Error('Missing input '+${JSON.stringify(label)}); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(el,${JSON.stringify(value)});el.dispatchEvent(new Event('input',{bubbles:true}));})()`);await delay(50); };
  const text = () => evaluate('document.body.innerText');
  const formText = () => evaluate('document.querySelector(".cloud-sync-form")?.innerText || ""');
  const formHas = value => `document.querySelector(".cloud-sync-form")?.innerText.includes(${JSON.stringify(value)})`;
  const has = value => `document.body.innerText.includes(${JSON.stringify(value)})`;
  const screenshot = async name => {const data=await send('Page.captureScreenshot',{format:'png'});await writeFile(`${output}/${name}.png`,Buffer.from(data.data,'base64'));};
  const openSettings = async () => {await wait('!!document.querySelector("button[title=设置]")','settings launcher');await evaluate('document.querySelector("button[title=设置]").click()');await delay(200);};
  const openSync = async () => {await evaluate('document.querySelector("button[aria-label=打开扩展]").click()');await wait('!!document.querySelector("#extension-custom-storage-sync")','sync extension');await evaluate('document.querySelector("#extension-custom-storage-sync").click()');await wait('!!document.querySelector(".cloud-sync-form")','sync form');await delay(200);};
  const configuring = '!!document.querySelector(".cloud-provider-select")';
  const credentials = async () => {await fill('服务器地址','https://www.bing.com/covelet-setup-fixture/');await fill('用户名','FIXTURE-USER');await fill('应用密码','FIXTURE-APP-PASSWORD');};
  const screenTools = { evaluate, send, delay, writeFile, output };
  await openSettings();await click('布局');
  await wait('!!document.querySelector("[role=slider][aria-label=每行图标数量]")','layout controls');
  for (const [label, expected] of [['每行图标数量',12],['内容最大宽度',1600],['图标大小',64],['图标间距',24]]) {
    assert.equal(await evaluate(`Number(document.querySelector('[role=slider][aria-label="${label}"]').getAttribute('aria-valuenow'))`),expected,'fresh default: '+label);
  }
  assert.equal(requests.length,0,'layout inspection performs no sync requests');
  await polishScreens(screenTools, 'layout-defaults', '.settings-modal', '.settings-content');
  await evaluate('document.querySelector(".settings-modal button[aria-label=关闭]").click()');
  await wait('!document.querySelector(".settings-modal")','settings closes');
  await openSync();await wait(configuring,'storage form');
  assert.equal(await evaluate('document.querySelector(".cloud-provider-select").value === "webdav"'),true);
  assert.equal(await evaluate('document.querySelector(".cloud-provider-select").options.length'),9);
  assert.equal(await evaluate('!!document.querySelector(".cloud-setup-steps")'),false);
  assert.doesNotMatch(await formText(),/下一步|上一步|推荐|Beta/);
  assert.match(await formText(),/服务器地址|用户名|应用密码|同步密码/);
  await screenshot('storage-form');
  await polishScreens(screenTools, 'storage-form', '.cloud-sync-form', '.cloud-sync-fields');
  await click('仅在本机使用');assert.equal(await evaluate('!!document.querySelector(".cloud-sync-form")'),false);
  assert.equal(await evaluate('new Promise(r=>chrome.storage.session.get("covelet.cloud.session.v1",v=>r(!!v["covelet.cloud.session.v1"])))'),false);
  await openSync();
  for(const [provider,required,absent] of [['通用 S3','S3 服务地址','用户名'],['Cloudflare R2','Bucket 名称','用户名'],['阿里云 OSS','地域','仓库所有者'],['GitHub','仓库名称','服务器地址'],['GitLab','项目 ID 或完整路径','Bucket 名称'],['OneDrive','Client ID','Bucket 名称'],['Google Drive','授权 Google Drive','Bucket 名称'],['Dropbox','App Key','Bucket 名称']]) {
    await chooseStorage(provider);assert.match(await formText(),new RegExp(required));assert.doesNotMatch(await formText(),new RegExp(absent));assert.match(await formText(),/同步密码|仅保存|保存并同步/);
    if(provider==='通用 S3') assert.equal(await evaluate('document.querySelector("select.cloud-address-style").value'),'path');
    if(['OneDrive','Google Drive','Dropbox'].includes(provider)) {
      assert.equal(await evaluate(`!![...document.querySelectorAll('.cloud-sync-form button')].find(button=>button.textContent.trim()===${JSON.stringify('授权 '+provider)})`),true);
      assert.equal(await evaluate(`!![...document.querySelectorAll('.cloud-sync-form label')].find(label=>label.textContent.trim()==='Secret Access Key')`),false);
    }
  }
  await chooseStorage('WebDAV');
  await fill('服务器地址','http://invalid.example/');await click('测试连接');assert.match(await text(),/WebDAV 地址无效/);assert.equal(requests.length,0);
  await credentials();authFailure=true;await click('测试连接');await wait(has('登录失败。请检查用户名和应用密码。'),'401 inline');assert.doesNotMatch(await text(),/PRIVATE-RESPONSE-MUST-NOT-LEAK/);
  authFailure=false;await click('修改配置');await click('测试连接');await wait(formHas('连接通过，可读取目录'),'test passes');assert.match(await formText(),/同步密码/);
  await fill('应用密码','FIXTURE-APP-PASSWORD-CHANGED');assert.doesNotMatch(await formText(),/连接通过，可读取目录/);
  await click('测试连接');await wait(formHas('连接通过，可读取目录'),'retest passes');
  await chooseStorage('GitHub');assert.doesNotMatch(await formText(),/连接通过，可读取目录/);
  await chooseStorage('WebDAV');await credentials();await click('测试连接');await wait(formHas('连接通过，可读取目录'),'provider switch requires new test');
  await screenshot('connection-tested');await polishScreens(screenTools, 'connection-tested', '.cloud-sync-form', '.cloud-sync-fields');
  await fill('同步密码','short');const beforePassword=requests.length;await click('保存并同步');assert.match(await text(),/至少需要 12 个字符/);assert.equal(requests.length,beforePassword);
  await fill('同步密码','FIXTURE-SYNC-PASSWORD');await evaluate('document.querySelector("button[role=switch]").click()');failWrites=true;
  await click('保存并同步');await wait(has('无法写入此目录。请检查目录的写入权限。'),'write failure visible',30000);
  assert.equal(await evaluate(configuring),false,'failed sync leaves the saved connection open');await screenshot('first-sync-failed');
  assert.equal(await evaluate('document.querySelector(".cloud-action-feedback").getBoundingClientRect().bottom <= document.querySelector(".cloud-sync-actions").getBoundingClientRect().top + 1'),true,'failure stays visible above actions');
  await send('Emulation.setDeviceMetricsOverride',{width:390,height:844,deviceScaleFactor:1,mobile:false});await delay(100);
  assert.equal(await evaluate('document.querySelector(".cloud-sync-form").scrollWidth <= document.querySelector(".cloud-sync-form").clientWidth + 1'),true,'failed sync fits narrow screen');await screenshot('first-sync-failed-narrow');
  await send('Emulation.setDeviceMetricsOverride',{width:1100,height:850,deviceScaleFactor:1,mobile:false});
  const beforeFallback=requests.length;await click('仅在本机使用');await wait('!document.querySelector(".cloud-sync-form")','local fallback closes');
  assert.equal(await evaluate('new Promise(r=>chrome.storage.session.get("covelet.cloud.session.v1",v=>r(!!v["covelet.cloud.session.v1"])))'),false);await delay(300);assert.equal(requests.length,beforeFallback,'fallback issues no cloud requests');
  await openSync();assert.match(await text(),/同步已锁定/);assert.doesNotMatch(await text(),/自动同步已开启/);assert.doesNotMatch(await formText(),/连接通过，可读取目录/);
  await click('修改配置');await credentials();await fill('同步密码','short');const beforeRetryPassword=requests.length;await evaluate('document.querySelector(".cloud-sync-form").requestSubmit()');assert.match(await text(),/至少需要 12 个字符/,'single form validates password without requiring a connection test');assert.equal(requests.length,beforeRetryPassword);await fill('同步密码','FIXTURE-SYNC-PASSWORD');await evaluate('document.querySelector("button[role=switch]").click()');failWrites=false;
  await click('保存并同步');await wait('!document.querySelector(".cloud-provider-select")','first sync success',45000);await wait(has('同步完成 ·'),'successful sync timestamp');assert.ok(objects.size>0);await wait(has('自动同步已开启'),'automatic sync enabled');await screenshot('first-sync-complete');
  for(const bytes of objects.values()){assert.equal(bytes.includes('FIXTURE-SYNC-PASSWORD'),false);assert.equal(bytes.includes('FIXTURE-APP-PASSWORD'),false);}
  // Stop the explicitly enabled background sync before measuring save-only I/O.
  await click('锁定');await wait(has('同步已锁定'),'pause automatic sync before save-only');
  await click('修改配置');await credentials();await fill('同步密码','FIXTURE-SYNC-PASSWORD');const beforeSave=requests.length;await click('仅保存');await wait('!document.querySelector(".cloud-provider-select")','save only returns to management');await wait(has('配置已更新'),'existing target saved');assert.equal(requests.length,beforeSave,'save-only without a connection test performs no WebDAV request');assert.doesNotMatch(await text(),/自动同步已开启/);
  await click('锁定');await wait(has('待测试'),'locking clears proof');assert.doesNotMatch(await formText(),/连接通过，可读取目录|用户名|应用密码/);
  await fill('同步密码','FIXTURE-SYNC-PASSWORD');const beforeUnlock=requests.length;await click('解锁');await wait(has('已解锁'),'unlock without connection verification');
  const unlockRequests=requests.slice(beforeUnlock);assert.equal(unlockRequests.length,1,'unlock checks the current password generation');assert.equal(unlockRequests[0].method,'GET');assert.ok(unlockRequests[0].url.endsWith('/password-epoch-v1.json'),'unlock only reads the password generation control file');assert.match(await text(),/待测试/);
  await writeFile(`${output}/results.json`,JSON.stringify({passed:true,fixtureObjects:objects.size,requests,checks:['fresh layout defaults: 12 columns, 1600px width, 64px icons, 24px gap','light/dark 1100/390px: layout and direct storage form','WebDAV default and nine selectable storage channels without badges or steps','S3 addressing and three account authorization forms','local escape before setup','provider selection immediately shows fields and sync password','HTTPS and Chinese 401 errors','test without password and credential/provider proof invalidation','password validation without mandatory connection test','failed first PUT is visible above saved connection actions','local fallback clears session and auto-sync','retry succeeds with encrypted writes','save-only without a connection test performs zero requests','password-only unlock remains unverified']},null,2));
}
