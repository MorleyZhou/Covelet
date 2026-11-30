// Test-only native Firefox automation. Uses the unmodified bundled executable;
// Marionette supports extension documents that Playwright's Juggler skips.

import { spawn } from 'node:child_process';
import { connect, createServer } from 'node:net';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const ELEMENT = 'element-6066-11e4-a52e-4f735466cecf';
async function deadline(promise, ms, message) {
  let timer;
  try { return await Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(Error(message)), ms); })]); }
  finally { clearTimeout(timer); }
}
async function unusedPort() {
  const server = createServer();
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  await new Promise(resolve => server.close(resolve)); return port;
}
async function ownedProfile(profile, output) {
  const actual = await realpath(profile), root = await realpath(output), relative = path.relative(root, actual);
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative) || !path.basename(actual).startsWith('firefox-profile-')) throw Error('Unsafe Firefox test-profile path');
  return actual;
}
export async function removeFirefoxProfile(profile, output) {
  if (!profile) return;
  let actual;
  try { actual = await ownedProfile(profile, output); } catch (reason) { if (reason.code === 'ENOENT') return; throw reason; }
  await rm(actual, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
async function marionetteConnection(port, process) {
  let socket;
  for (let attempt = 0; attempt < 200; attempt++) {
    if (process.exitCode !== null) throw Error('Firefox exited before Marionette started');
    try {
      socket = await new Promise((resolve, reject) => {
        const candidate = connect({ host: '127.0.0.1', port });
        candidate.once('error', reject); candidate.once('connect', () => resolve(candidate));
      }); break;
    } catch { await delay(100); }
  }
  if (!socket) throw Error('Firefox Marionette loopback connection timed out');
  let bytes = Buffer.alloc(0), nextId = 0, active, greet, rejectGreeting, queue = Promise.resolve();
  const greeting = new Promise((resolve, reject) => { greet = resolve; rejectGreeting = reject; });
  const disconnected = () => { active?.reject(Error('Firefox Marionette disconnected')); active = null; rejectGreeting(Error('Firefox Marionette disconnected')); };
  socket.on('error', disconnected); socket.on('close', disconnected);
  socket.on('data', chunk => {
    bytes = Buffer.concat([bytes, chunk]);
    while (bytes.length) {
      const colon = bytes.indexOf(58); if (colon === -1) return;
      const prefix = bytes.subarray(0, colon).toString();
      if (!/^\d{1,9}$/u.test(prefix) || Number(prefix) > 32 * 1024 * 1024) { socket.destroy(); return; }
      const size = Number(prefix); if (bytes.length < colon + 1 + size) return;
      let packet; try { packet = JSON.parse(bytes.subarray(colon + 1, colon + 1 + size).toString()); } catch { socket.destroy(); return; }
      bytes = bytes.subarray(colon + 1 + size);
      if (greet) { greet(packet); greet = null; continue; }
      if (!Array.isArray(packet) || packet[0] !== 1 || !active || packet[1] !== active.id) continue;
      const pending = active; active = null;
      if (packet[2]) pending.reject(Object.assign(Error(`Firefox ${packet[2].error || 'command error'}: ${String(packet[2].message || '').slice(0, 1200)}`), { code: packet[2].error }));
      else pending.resolve(packet[3]);
    }
  });
  await deadline(greeting, 10000, 'Firefox Marionette greeting timed out');
  return {
    command(name, parameters = {}, timeout = 30000) {
      const perform = () => new Promise((resolve, reject) => {
        const id = ++nextId, timer = setTimeout(() => { active = null; reject(Error(`Firefox ${name} timed out`)); }, timeout);
        const settle = fn => value => { clearTimeout(timer); fn(value); };
        active = { id, resolve: settle(resolve), reject: settle(reject) };
        const body = Buffer.from(JSON.stringify([0, id, name, parameters]));
        socket.write(Buffer.concat([Buffer.from(`${body.length}:`), body]));
      });
      const pending = queue.catch(() => {}).then(perform); queue = pending.catch(() => {}); return pending;
    },
    close() { socket.destroy(); },
  };
}
const valueOf = result => result && Object.hasOwn(result, 'value') ? result.value : result;

export async function launchFirefoxMarionette({ extensionRoot, output, profile: priorProfile, headless = true, acceptInsecureCerts = false, firefoxUserPrefs = {} } = {}) {
  await mkdir(output, { recursive: true });
  const extension = await realpath(extensionRoot), manifest = JSON.parse(await readFile(path.join(extension, 'manifest.json'), 'utf8'));
  const profile = priorProfile ? await ownedProfile(priorProfile, output) : await mkdtemp(path.join(output, 'firefox-profile-'));
  const downloads = path.join(output, 'downloads'); await mkdir(downloads, { recursive: true });
  const port = await unusedPort(), prefs = {
    'marionette.enabled': true, 'marionette.port': port, 'marionette.host': '127.0.0.1',
    'browser.shell.checkDefaultBrowser': false, 'browser.startup.homepage_override.mstone': 'ignore',
    'browser.startup.homepage': 'about:blank', 'browser.startup.page': 0, 'browser.sessionstore.resume_from_crash': false,
    'datareporting.policy.dataSubmissionEnabled': false, 'datareporting.healthreport.uploadEnabled': false,
    'toolkit.telemetry.enabled': false, 'toolkit.telemetry.unified': false, 'browser.tabs.warnOnClose': false,
    'browser.download.folderList': 2, 'browser.download.dir': downloads, 'browser.download.useDownloadDir': true,
    'browser.download.always_ask_before_handling_new_types': false,
    'browser.helperApps.neverAsk.saveToDisk': 'application/json,application/zip,application/octet-stream,text/markdown,text/plain',
    'intl.accept_languages': 'zh-CN,zh,en', ...firefoxUserPrefs,
  };
  await writeFile(path.join(profile, 'user.js'), Object.entries(prefs).map(([key, value]) => `user_pref(${JSON.stringify(key)}, ${JSON.stringify(value)});`).join('\n'));
  const process = spawn(nativeFirefoxExecutable, ['-no-remote', '-profile', profile, '-marionette', '--remote-allow-system-access', ...(headless ? ['-headless'] : [])],
    { windowsHide: true, env: { ...globalThis.process.env, MOZ_REMOTE_ALLOW_SYSTEM_ACCESS: '1' }, stdio: ['ignore', 'pipe', 'pipe'] });
  let stderr = '', client, exited = false;
  const exit = new Promise(resolve => { process.once('exit', () => { exited = true; resolve(); }); process.once('error', () => { exited = true; resolve(); }); });
  process.stdout.on('data', () => {}); process.stderr.on('data', chunk => { stderr = (stderr + chunk.toString()).slice(-8000); });
  async function close() {
    if (client && !exited) await client.command('Marionette:Quit', { flags: ['eForceQuit'] }, 5000).catch(() => {});
    client?.close();
    if (!exited) await deadline(exit, 5000, 'Firefox has not exited yet').catch(() => {});
    if (!exited) { process.kill(); await deadline(exit, 5000, 'Firefox process did not exit').catch(() => {}); }
  }
  try {
    client = await marionetteConnection(port, process);
    const command = async (name, parameters, timeout) => valueOf(await client.command(name, parameters, timeout));
    const session = await command('WebDriver:NewSession', { capabilities: { alwaysMatch: { acceptInsecureCerts, strictFileInteractability: false } } });
    await command('WebDriver:SetTimeouts', { implicit: 0, pageLoad: 30000, script: 30000 });
    const addonId = await command('Addon:Install', { path: extension, temporary: true });
    const expected = manifest.browser_specific_settings?.gecko?.id;
    if (!expected || addonId !== expected) throw Error('Firefox installed an unexpected temporary extension');
    await command('Marionette:SetContext', { value: 'chrome' });
    const origin = await command('WebDriver:ExecuteScript', { script: 'return WebExtensionPolicy.getByID(arguments[0]).getURL("").replace(/\\/$/, "");', args: [expected] });
    if (typeof origin !== 'string' || !/^moz-extension:\/\/[a-z\d-]+$/iu.test(origin)) throw Error('Firefox extension UUID could not be verified');
    await command('Marionette:SetContext', { value: 'content' });
    await command('WebDriver:SetWindowRect', { width: 1280, height: 900 });
    const evaluate = (fn, arg) => command('WebDriver:ExecuteScript', { script: `return (${fn.toString()})(arguments[0]);`, args: [arg ?? null], newSandbox: false });
    const pages = new Map(); let operations = Promise.resolve();
    const onPage = (handle, action) => {
      const operation = operations.catch(() => {}).then(async () => {
        await command('WebDriver:SwitchToWindow', { handle, focus: true }); return action();
      });
      operations = operation.catch(() => {}); return operation;
    };
    function pageFor(handle) {
      if (pages.has(handle)) return pages.get(handle);
      const find = selector => command('WebDriver:FindElement', { using: 'css selector', value: selector });
      const elementId = element => element?.[ELEMENT] || element?.ELEMENT || element?.id;
      const page = {
        handle,
        url: () => onPage(handle, () => command('WebDriver:GetCurrentURL')),
        goto: url => onPage(handle, () => command('WebDriver:Navigate', { url })),
        evaluate: (fn, arg) => onPage(handle, () => evaluate(fn, arg)),
        find: selector => onPage(handle, async () => {
          const element = await find(selector), id = elementId(element);
          if (!id) throw Error('Firefox did not return a native element identity');
          return { ...element, id, click: () => onPage(handle, () => command('WebDriver:ElementClick', { id })),
            sendKeys: text => onPage(handle, () => command('WebDriver:ElementSendKeys', { id, text: String(text) })),
            clear: () => onPage(handle, () => command('WebDriver:ElementClear', { id })) };
        }),
        click: selector => onPage(handle, async () => command('WebDriver:ElementClick', { id: elementId(await find(selector)) })),
        fill: (selector, text) => onPage(handle, async () => {
          const id = elementId(await find(selector)); await command('WebDriver:ElementClear', { id });
          await command('WebDriver:ElementSendKeys', { id, text: String(text) });
        }),
        setFiles: (selector, files) => onPage(handle, async () => command('WebDriver:ElementSendKeys', { id: elementId(await find(selector)), text: (Array.isArray(files) ? files : [files]).map(file => path.resolve(file)).join('\n') })),
        text: selector => onPage(handle, async () => command('WebDriver:GetElementText', { id: elementId(await find(selector)) })),
        async waitFor(selector, { timeout = 30000 } = {}) {
          const until = Date.now() + timeout; let reason;
          do { try { return await page.find(selector); } catch (error) { reason = error; await delay(100); } } while (Date.now() < until);
          throw reason;
        },
        screenshot: destination => onPage(handle, async () => {
          const bytes = Buffer.from(await command('WebDriver:TakeScreenshot', { full: false }), 'base64');
          if (destination) await writeFile(destination, bytes); return bytes;
        }),
        close: () => onPage(handle, () => command('WebDriver:CloseWindow')),
      };
      pages.set(handle, page); return page;
    }
    return { profile, origin, manifest, addonId, downloads, command, close, acceptInsecureCerts, stderr: () => stderr,
      browserVersion: session.capabilities?.browserVersion || session.browserVersion || 'unknown',
      async newtab(url = `${origin}/${manifest.chrome_url_overrides.newtab}`) {
        const result = await command('WebDriver:NewWindow', { type: 'tab', focus: true }), page = pageFor(result.handle);
        await page.goto(url); return page;
      },
      page: pageFor,
    };
  } catch (error) {
    await close(); if (!priorProfile) await removeFirefoxProfile(profile, output); throw error;
  }
}

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { unzipSync } from 'fflate';

const appRoot = fileURLToPath(new URL('..', import.meta.url));
const output = path.resolve(appRoot, '../output/playwright/covelet/0.7.1/firefox-native');
const nativeFirefoxExecutable = process.env.COVELET_FIREFOX_EXECUTABLE;
const currentRoot = path.join(appRoot, 'dist/extension-firefox');
const previousZip = process.env.COVELET_FIREFOX_PREVIOUS_ZIP || path.resolve(appRoot, '../output/releases/v0.7.0/distribution/covelet-0.7.0-firefox.zip');
const catalog = JSON.parse(await readFile(path.join(appRoot, 'src/i18n/catalog.json'), 'utf8'));
const receipt = { format: 'covelet-0.7.1-native-firefox-smoke', version: 1, startedAt: new Date().toISOString(),
  method: 'Official native Firefox supplied explicitly; raw Marionette protocol and actual temporary addon documents. No browser automation library or patched browser executable.',
  result: 'not-run', stages: [], checks: {}, limitations: [
    'Temporary same-ID reinstall exercises in-place local-data preservation; it is not signed AMO auto-update acceptance.',
    'Permission checks inspect real browser declarations and grants; native account OAuth and store signing remain separate.',
    'Provider selection smoke makes no authenticated cloud-provider requests.',
  ] };
const sessions = [], profiles = new Set(); let scratch, stage = 'preflight', marker = 0;
const at = (value) => { stage = value; receipt.stages.push(value); console.log(JSON.stringify({ stage: value })); };
const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');
async function until(page, fn, arg, label, timeout = 20000) {
  const end = Date.now() + timeout;
  do { if (await page.evaluate(fn, arg)) return; await delay(100); } while (Date.now() < end);
  throw Error(`Native Firefox smoke timed out: ${label}`);
}
async function target(page, text, { selector = 'button', scope = 'body', command = false } = {}) {
  const id = `firefox-smoke-${++marker}`;
  await until(page, ({ id, text, selector, scope, command }) => {
    const element = [...(document.querySelector(scope)?.querySelectorAll(selector) || [])].find((node) => node.getBoundingClientRect().width && node.getBoundingClientRect().height && !node.disabled
      && (node.getAttribute('aria-label') === text || (command ? node.querySelector('strong')?.textContent.trim() : node.textContent.trim()) === text));
    if (!element) return false; element.setAttribute('data-native-smoke', id); return true;
  }, { id, text, selector, scope, command }, text);
  return `[data-native-smoke="${id}"]`;
}
async function click(page, text, options) { await page.click(await target(page, text, options)); await delay(120); }
async function closeDialog(page) { await click(page, '关闭', { scope: '[role="dialog"]' }); await until(page, () => !document.querySelector('[role="dialog"]'), null, 'dialog closed'); }
async function chinese(page) {
  await page.waitFor('.owntab'); const locale = await page.evaluate(() => document.documentElement.lang);
  if (locale === 'zh-CN') return;
  await click(page, catalog['打开设置']?.[locale] || catalog['打开设置'].en); await page.click('#settings-tab-appearance');
  await page.click('.language-setting [role="combobox"]'); await click(page, '简体中文', { selector: '[role="option"]' });
  await until(page, () => document.documentElement.lang === 'zh-CN', null, 'Chinese UI'); await closeDialog(page);
}
async function fill(page, label, value, scope = '[role="dialog"]') {
  const id = `firefox-input-${++marker}`;
  await until(page, ({ id, label, scope }) => {
    const element = [...document.querySelector(scope).querySelectorAll('input,textarea')].find((node) => node.getBoundingClientRect().width && !node.disabled
      && (node.getAttribute('aria-label') === label || [...node.labels || []].some((owner) => owner.textContent.trim() === label)));
    if (!element) return false; element.setAttribute('data-native-smoke', id); return true;
  }, { id, label, scope }, label);
  await page.fill(`[data-native-smoke="${id}"]`, value);
}
async function layout(page) {
  await click(page, '打开设置'); await page.click('#settings-tab-layout');
  const values = await page.evaluate(() => Object.fromEntries(['每行图标数量', '内容最大宽度', '图标大小', '图标间距'].map((label) => [label,
    Number([...document.querySelectorAll('[role="slider"]')].find((node) => node.getAttribute('aria-label') === label)?.getAttribute('aria-valuenow'))])));
  await closeDialog(page); return values;
}
async function command(page, name) {
  await click(page, '命令面板'); await page.waitFor('.command-palette input');
  await click(page, name, { selector: '.command-result', command: true }); await page.waitFor('[role="dialog"]');
}
async function providers(page) {
  await command(page, '自备存储同步'); await page.waitFor('.cloud-provider-select');
  const entries = await page.evaluate(() => [...document.querySelector('.cloud-provider-select').options].map((option) => ({ value: option.value, text: option.textContent })));
  assert.deepEqual(entries.map((entry) => entry.value), ['webdav', 's3', 'r2', 'oss', 'github', 'gitlab', 'onedrive', 'gdrive', 'dropbox']);
  const forms = [];
  for (const [index, entry] of entries.entries()) {
    const select = await page.find('.cloud-provider-select'); await select.sendKeys('\uE011' + '\uE015'.repeat(index) + '\uE007');
    await until(page, (value) => document.querySelector('.cloud-provider-select')?.value === value, entry.value, `selected ${entry.value}`);
    const form = await page.evaluate(() => ({ provider: document.querySelector('.cloud-provider-select').value,
      labels: [...document.querySelectorAll('.cloud-sync-form label')].map((label) => label.textContent.trim()),
      steps: Boolean(document.querySelector('.cloud-setup-steps')), text: document.querySelector('.cloud-sync-form').textContent }));
    assert.equal(form.steps, false); assert.doesNotMatch(form.text, /Beta|推荐/u);
    const expected = entry.value === 'webdav' ? '服务器地址' : entry.value === 's3' ? 'S3 服务地址' : entry.value === 'r2' ? '账户 API 地址'
      : entry.value === 'oss' ? 'Bucket 访问域名' : entry.value === 'github' ? '仓库所有者' : entry.value === 'gitlab' ? '项目 ID 或完整路径'
        : entry.value === 'onedrive' ? 'Client ID' : entry.value === 'dropbox' ? 'App Key' : '保存目录';
    assert(form.labels.some((label) => label.startsWith(expected)), `${entry.value}: missing ${expected}`);
    forms.push({ provider: entry.value, expectedField: expected, visible: true });
  }
  await page.screenshot(path.join(output, 'native-sync-providers.png')); await closeDialog(page); return forms;
}
async function imported(page, filename) {
  await command(page, '导入网址与书签 HTML'); await page.setFiles('.bookmark-import-modal input[type="file"]', filename);
  await until(page, () => document.querySelectorAll('.bookmark-import-row').length === 2, null, 'import preview');
  await click(page, '确认导入', { scope: '.bookmark-import-modal' });
  await until(page, () => !document.querySelector('.bookmark-import-modal'), null, 'bookmark import complete');
}
async function launch(extensionRoot) {
  const browser = await launchFirefoxMarionette({ extensionRoot, output, headless: process.env.COVELET_FIREFOX_HEADED !== '1' });
  sessions.push(browser); profiles.add(browser.profile); const page = await browser.newtab(); await chinese(page); return { browser, page };
}
try {
  await mkdir(output, { recursive: true });
  assert(nativeFirefoxExecutable, 'Set COVELET_FIREFOX_EXECUTABLE to an official native Firefox executable.');
  const executable = await realpath(nativeFirefoxExecutable);
  assert(!/[\\/]ms-playwright[\\/]|[\\/]node_modules[\\/]playwright(?:-core)?[\\/]/iu.test(executable), 'Patched browser distributions are not allowed.');
  const manifest = JSON.parse(await readFile(path.join(currentRoot, 'manifest.json'), 'utf8'));
  assert.equal(manifest.version, '0.7.1'); assert.equal(manifest.browser_specific_settings.gecko.id, 'covelet@morleyzhou.github.io');
  receipt.executable = { path: executable, sha256: hash(await readFile(executable)) };
  scratch = await mkdtemp(path.join(output, 'firefox-smoke-'));
  at('fresh-native-extension-and-permissions');
  const fresh = await launch(currentRoot); receipt.browserVersion = fresh.browser.browserVersion;
  receipt.permissions = await fresh.page.evaluate(async () => ({ declared: browser.runtime.getManifest().permissions,
    granted: await browser.permissions.getAll(), identityRedirect: browser.identity.getRedirectURL(),
    graphGranted: await browser.permissions.contains({ origins: ['https://graph.microsoft.com/*'] }),
    dropboxGranted: await browser.permissions.contains({ origins: ['https://api.dropboxapi.com/*'] }) }));
  assert(receipt.permissions.declared.includes('identity')); assert.equal(receipt.permissions.graphGranted, false); assert.equal(receipt.permissions.dropboxGranted, false);
  assert(Array.isArray(receipt.permissions.granted.data_collection), 'Native Firefox must support the declared data consent API.');
  receipt.checks.nativeRuntimeAndOptionalHostGrants = true;
  at('fresh-layout-and-nine-provider-forms');
  receipt.freshLayout = await layout(fresh.page);
  assert.deepEqual(receipt.freshLayout, { 每行图标数量: 12, 内容最大宽度: 1600, 图标大小: 64, 图标间距: 24 });
  receipt.providers = await providers(fresh.page); receipt.checks.nineDirectProviderForms = true; receipt.checks.freshLayout = true;
  const bookmarkFile = path.join(scratch, 'bookmarks.html');
  await writeFile(bookmarkFile, '<!DOCTYPE NETSCAPE-Bookmark-file-1><DL><DT><H3>书签栏</H3><DL><DT><H3>原始 / 名称</H3><DL><DT><A HREF="https://first.native-fixture.invalid/">First</A></DL><DT><H3>原始 / 名称</H3><DL><DT><A HREF="https://second.native-fixture.invalid/">Second</A></DL></DL></DL>');
  at('native-local-bookmark-original-titles'); await imported(fresh.page, bookmarkFile);
  await until(fresh.page, () => [...document.querySelectorAll('.site-name')].filter((node) => node.textContent === '原始 / 名称').length === 2, null, 'two original duplicate folder titles');
  receipt.checks.duplicateOriginalFolderTitles = true;
  at('legacy-package-in-place-upgrade');
  const legacyRoot = path.join(scratch, 'legacy'); await mkdir(legacyRoot);
  const prior = unzipSync(await readFile(previousZip));
  assert.equal(JSON.parse(decoder(prior['manifest.json'])).version, '0.7.0');
  for (const [name, bytes] of Object.entries(prior)) {
    assert(!name.startsWith('/') && !name.includes('\\') && !name.split('/').includes('..'));
    const target = path.join(legacyRoot, name); if (name.endsWith('/')) await mkdir(target, { recursive: true }); else { await mkdir(path.dirname(target), { recursive: true }); await writeFile(target, bytes); }
  }
  const legacy = await launch(legacyRoot); receipt.legacyLayout = await layout(legacy.page);
  await click(legacy.page, '添加网站'); await fill(legacy.page, '网址', 'https://retained.native-fixture.invalid/'); await fill(legacy.page, '名称', 'NATIVE-071-UPGRADE-RETAINED');
  await click(legacy.page, '添加', { scope: '[role="dialog"]' }); await until(legacy.page, () => !document.querySelector('[role="dialog"]'), null, 'legacy saved site');
  const originalOrigin = legacy.browser.origin;
  // Replacing a temporary addon discards its open extension documents. Keep
  // Marionette's selected browsing context on the untouched about:blank tab.
  const handles = await legacy.browser.command('WebDriver:GetWindowHandles');
  const safeHandle = handles.find((handle) => handle !== legacy.page.handle); assert(safeHandle);
  await legacy.browser.command('WebDriver:SwitchToWindow', { handle: safeHandle, focus: true });
  at('same-id-temporary-addon-replacement');
  const installed = await legacy.browser.command('Addon:Install', { path: currentRoot, temporary: true }); assert.equal(installed, manifest.browser_specific_settings.gecko.id);
  await legacy.browser.command('WebDriver:SwitchToWindow', { handle: safeHandle, focus: true });
  at('upgraded-native-data-and-forms');
  const upgradedPage = await legacy.browser.newtab(); await chinese(upgradedPage);
  await until(upgradedPage, () => browser.runtime.getManifest().version === '0.7.1' && [...document.querySelectorAll('.site-name')].some((node) => node.textContent === 'NATIVE-071-UPGRADE-RETAINED'), null, 'retained local navigation after upgrade');
  const upgradedUrl = new URL(await upgradedPage.url()); assert.equal(`${upgradedUrl.protocol}//${upgradedUrl.host}`, originalOrigin);
  receipt.upgradedLayout = await layout(upgradedPage); assert.deepEqual(receipt.upgradedLayout, receipt.legacyLayout);
  await providers(upgradedPage); await upgradedPage.screenshot(path.join(output, 'native-upgrade-preserved.png'));
  receipt.checks.sameIdInPlaceUpgradePreservesNavigationAndLayout = true; receipt.result = 'passed'; at('passed');
} catch (cause) {
  receipt.result = 'failed'; receipt.failureStage = stage; receipt.failureCode = cause instanceof assert.AssertionError ? 'ASSERTION_FAILED' : 'NATIVE_FIREFOX_SMOKE_FAILED';
  receipt.failure = String(cause.message || cause).slice(0, 900); console.error(JSON.stringify({ stage, code: receipt.failureCode, message: receipt.failure })); process.exitCode = 1;
  for (const [index, browser] of sessions.entries()) try { const handle = await browser.command('WebDriver:GetWindowHandle'); await browser.page(handle).screenshot(path.join(output, `native-failure-${index}.png`)); } catch {}
} finally {
  for (const browser of sessions.reverse()) try { await browser.close(); } catch { (receipt.cleanup ||= []).push('BROWSER_CLOSE_FAILED'); }
  for (const profile of profiles) try { await removeFirefoxProfile(profile, output); } catch { (receipt.cleanup ||= []).push('PROFILE_CLEANUP_FAILED'); }
  if (scratch) {
    const actual = await realpath(scratch), root = await realpath(output), relative = path.relative(root, actual);
    assert(relative && !relative.startsWith('..') && !path.isAbsolute(relative) && path.basename(actual).startsWith('firefox-smoke-'));
    await rm(actual, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
  receipt.finishedAt = new Date().toISOString(); await mkdir(output, { recursive: true }); await writeFile(path.join(output, 'native-smoke.json'), JSON.stringify(receipt, null, 2));
}
function decoder(bytes) { return new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
