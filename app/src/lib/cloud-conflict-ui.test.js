import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import { JSDOM } from 'jsdom';
import React, { act } from 'react';
import { PresentationContext } from './presentation.js';
import { LANGUAGES } from '../i18n/index.js';
import catalog from '../i18n/catalog.json' with { type: 'json' };
import { readFile } from 'node:fs/promises';

const appRoot = fileURLToPath(new URL('../../', import.meta.url));
const engineSource = `
  const profile = { provider: 'webdav', endpoint: 'https://dav.example.test/dav/', prefix: 'qa' };
  const conflictRun = { id: 'run-1', startedAt: 1000, finishedAt: 2000, outcome: 'conflict', newConflictCount: 2 };
  const subscribers = new Set();
  export const engine = {
    runs: [], choices: [], gate: null, status: null, syncs: 0, previews: 0, recovery: false, undo: 0,
    reset(legacy, fresh) {
      this.runs = legacy || fresh ? [] : [conflictRun];
      this.profile = fresh ? null : { ...profile }; this.autoSync = false;
      this.tests = []; this.saves = []; this.permissions = [];
      this.testError = null;
      this.oauthCalls = []; this.oauthGate = null; this.oauthError = null;
      this.oauthConfigured = true; this.oauthSupported = true;
      this.choices = []; this.gate = null; this.previewGate = null; this.syncs = 0; this.previews = 0; this.recovery = false; this.undo = 0; this.recoveryError = false;
      this.passwordChanges = []; this.passwordChangeError = null; this.unlockAttempts = []; this.unlockError = null;
      this.rows = [
        { id: 'note-1', label: 'Shared note', status: 'both', local: { body: 'this device' }, remote: { body: 'cloud' }, merged: { body: 'this device' }, choice: 'local', conflict: true },
        { id: 'note-2', label: 'Local note', status: 'one', local: { body: 'unique' }, remote: undefined, merged: { body: 'unique' }, choice: 'merged', conflict: false },
        { id: 'note-3', label: 'Deleted note', status: 'deleted', local: undefined, remote: { body: 'modified' }, merged: { body: 'modified' }, choice: 'remote', conflict: true },
      ];
      this.status = fresh
        ? { phase: 'idle', unlocked: false, pending: 0, conflicts: 0, lastSync: 0, message: '' }
        : { phase: 'conflict', unlocked: true, pending: 0, conflicts: 2, lastSync: 0, message: '有冲突待处理' };
    },
    update(change) {
      this.status = { ...this.status, ...change };
      for (const listener of subscribers) listener(this.status);
    }
  };
  export const supportsCloudSync = () => true;
  export const getCloudSyncStatus = () => engine.status;
  export const acceptBackgroundCloudSyncStatus = value => engine.update(value);
  export const subscribeCloudSyncStatus = (listener) => {
    subscribers.add(listener); return () => subscribers.delete(listener);
  };
  export const subscribeBackgroundCloudSyncStatus = subscribeCloudSyncStatus;
  export const getBackgroundCloudSyncStatus = getCloudSyncStatus;
  export const loadCloudSyncSettings = async () => ({ profile: engine.profile && { ...engine.profile }, autoSync: engine.autoSync, credentialsStored: Boolean(engine.profile), unlocked: engine.status.unlocked });
  export async function requestSiteAccess(origin) { engine.permissions.push(...(Array.isArray(origin) ? origin : [origin])); return true; }
  export const cloudOAuthInfo = () => ({ supported: engine.oauthSupported, configured: engine.oauthConfigured, redirectUri: 'https://synthetic.chromiumapp.org/covelet-cloud' });
  export async function authorizeCloudDrive(profile, options = {}) {
    engine.oauthCalls.push({ profile: { ...profile }, signal: options.signal });
    await engine.oauthGate;
    if (options.signal?.aborted) throw Object.assign(Error('已取消存储授权。'), { code: 'CLOUD_OAUTH_CANCELLED' });
    if (engine.oauthError) throw engine.oauthError;
    return { token: 'SYNTHETIC-OAUTH-ACCESS', refreshToken: 'SYNTHETIC-OAUTH-REFRESH', expiresAt: '9999999999999', authMode: 'pkce' };
  }
  export async function testCloudConnection(profile, secrets) {
    engine.tests.push({ profile, secrets });
    if (engine.testError) throw engine.testError;
    return { testedAt: 1234, scope: 'directory-read' };
  }
  export async function saveCloudSyncSettings(profile, secrets, password, options) {
    engine.saves.push({ profile, secrets, password, options });
    engine.profile = { ...profile }; engine.autoSync = options.autoSync;
    engine.update({ phase: 'idle', unlocked: true, conflicts: 0 });
    return loadCloudSyncSettings();
  }
  export const getCloudSyncRuns = async () => engine.runs.slice();
  export const getCloudSyncConflicts = async () => engine.status.conflicts ? [
    { id: 'notes', namespace: 'preferences', key: 'covelet.tools.v1' },
    { id: 'icon', namespace: 'navigation-icons', key: 'https://private.example/favicon.png' },
  ] : [];
  export async function previewCloudSyncMerge() { engine.previews++; await engine.previewGate; return { token: 'preview-1', rows: engine.rows }; }
  export async function applyCloudSyncMerge(selection) {
    engine.choices.push(selection);
    await engine.gate;
    engine.recovery = true;
    engine.update({ phase: 'saved', conflicts: 0 });
  }
  export async function undoCloudSyncMerge() { engine.undo++; engine.recovery = false; }
  export const getCloudSyncMergeRecovery = async () => { if (engine.recoveryError) throw Error('Read failure'); return engine.recovery; };
  export async function changeCloudSyncPassword(currentPassword, newPassword) {
    engine.passwordChanges.push({ currentPassword, newPassword });
    await engine.gate;
    if (engine.passwordChangeError) throw engine.passwordChangeError;
    engine.update({ phase: 'locked', unlocked: false, message: '同步连接已锁定' });
    return { requiresUnlock: true, unlocked: false };
  }
  export async function unlockCloudSync(secrets, password) {
    engine.unlockAttempts.push({ secrets, password });
    if (engine.unlockError) throw engine.unlockError;
    engine.update({ phase: 'idle', unlocked: true, message: '' });
    return loadCloudSyncSettings();
  }
  export async function requestBackgroundCloudSync() {
    engine.syncs++;
    engine.update({ phase: 'syncing', message: '正在同步…' });
    engine.runs = [{ id: 'run-' + (engine.syncs + 1), startedAt: 2500, finishedAt: 3000, outcome: 'success', newConflictCount: 0 }, ...engine.runs];
    engine.update({ phase: 'saved', conflicts: 0, lastSync: 3000, message: '' });
    return engine.status;
  }
  const unexpected = () => { throw Error('Unexpected sync I/O in conflict UI test'); };
  export const lockCloudSync = unexpected, useLocalOnlyCloudSync = unexpected, syncCloudNow = unexpected;
`;

test('sync settings configure connections and preview record choices', async (t) => {
  const temporary = await mkdtemp(join(appRoot, 'node_modules', '.covelet-conflict-ui-'));
  const output = join(temporary, 'settings.mjs');
  const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'https://covelet.test/', pretendToBeVisual: true });
  const globals = new Map();
  const expose = (key, value) => {
    globals.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  };
  for (const key of ['window', 'document', 'Node', 'NodeFilter', 'Element', 'HTMLElement', 'HTMLInputElement', 'HTMLFormElement', 'DocumentFragment', 'MutationObserver', 'CustomEvent', 'Event']) expose(key, key === 'window' ? dom.window : dom.window[key]);
  // JSDOM has no layout observer; these tests inspect switch state, not size.
  expose('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  expose('getComputedStyle', dom.window.getComputedStyle.bind(dom.window));
  expose('requestAnimationFrame', dom.window.requestAnimationFrame.bind(dom.window));
  expose('cancelAnimationFrame', dom.window.cancelAnimationFrame.bind(dom.window));
  expose('IS_REACT_ACT_ENVIRONMENT', true);
  t.after(async () => {
    dom.window.close();
    for (const [key, descriptor] of globals) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete globalThis[key];
    }
    assert.equal(dirname(temporary), join(appRoot, 'node_modules'));
    assert.ok(basename(temporary).startsWith('.covelet-conflict-ui-'));
    await rm(temporary, { recursive: true, force: true });
  });
  await build({
    stdin: { contents: "export { default as CloudSyncSettings } from './src/components/CloudSyncSettings.jsx'; export { engine } from 'fixture:cloud-sync';", resolveDir: appRoot, sourcefile: 'conflict-ui-entry.mjs' },
    outfile: output, bundle: true, platform: 'node', format: 'esm', packages: 'external', jsx: 'automatic', loader: { '.css': 'empty' },
    plugins: [{
      name: 'conflict-engine-fixture',
      setup(builder) {
        builder.onResolve({ filter: /(?:cloud-sync(?:-background)?\.js|cloud-oauth\.js|site-info\.js|^fixture:cloud-sync)$/ }, () => ({ path: 'engine', namespace: 'conflict-fixture' }));
        builder.onResolve({ filter: /CloudHistory\.jsx$/ }, () => ({ path: 'history', namespace: 'conflict-fixture' }));
        builder.onLoad({ filter: /.*/, namespace: 'conflict-fixture' }, ({ path }) => ({ contents: path === 'engine' ? engineSource : 'export default function CloudHistory() { return null; }', loader: 'js' }));
        // These must be the same React contexts/catalog used by the test host.
        builder.onResolve({ filter: /presentation\.js$/ }, () => ({ path: new URL('./presentation.js', import.meta.url).href, external: true }));
        builder.onResolve({ filter: /i18n\/index\.js$/ }, () => ({ path: new URL('../i18n/index.js', import.meta.url).href, external: true }));
      },
    }],
  });
  const { CloudSyncSettings, engine } = await import(pathToFileURL(output).href);
  const { createRoot } = await import('react-dom/client');
  async function fixture(active, { legacy = false, fresh = false } = {}) {
    engine.reset(legacy, fresh);
    document.body.innerHTML = '<div class="owntab"><div id="settings-root"></div></div>';
    const root = createRoot(document.querySelector('#settings-root'));
    const busy = [];
    let unlocks = 0;
    const requestUnlock = () => { unlocks++; };
    const render = async (nextActive) => {
      await act(async () => root.render(React.createElement(PresentationContext.Provider, {
        value: { active: nextActive, hiddenKeys: new Set(['note:hidden-note']), requestUnlock },
      }, React.createElement(CloudSyncSettings, { onBusyChange: value => busy.push(value) }))));
    };
    await render(active);
    return { busy, render, get unlocks() { return unlocks; }, async close() { await act(async () => root.unmount()); } };
  }
  const group = () => document.querySelector('[role="group"][aria-label="合并同步记录"]');
  const button = (name, root = group()) => [...(root?.querySelectorAll('button') || [])].find(element => element.textContent.trim() === name);
  async function click(control) {
    assert.ok(control, 'expected a real rendered button');
    assert.equal(control.disabled, false, 'the action must be enabled');
    await act(async () => { control.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true })); });
  }
  async function fill(label, value) {
    const field = [...document.querySelectorAll('label')].find(element => element.textContent.trim() === label)?.querySelector('input');
    assert.ok(field, 'expected password input: ' + label);
    await act(async () => {
      Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, 'value').set.call(field, value);
      field.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    });
  }

  const field = (label) => [...document.querySelectorAll('label')].find(element => element.textContent.trim() === label)?.querySelector('input');
  const setupButton = name => button(name, document);
  async function chooseStorage(label) {
    const select = document.querySelector('.cloud-provider-select');
    assert.ok(select, 'expected the storage provider dropdown');
    assert.equal(select.disabled, false, 'storage selection must be enabled');
    const option = [...select.options].find(option => option.textContent.trim() === label);
    assert.ok(option, 'expected provider option: ' + label);
    await act(async () => { select.value = option.value; select.dispatchEvent(new dom.window.Event('change', { bubbles: true })); });
  }
  async function connectionDraft() {
    await fill('服务器地址', 'https://dav.example.test/dav/');
    await fill('用户名', 'synthetic-user');
    await fill('应用密码', 'synthetic-access-password');
  }

  await t.test('new connections show the selected provider form and all save controls immediately', async () => {
    const ui = await fixture(false, { fresh: true });
    try {
      assert.equal(document.querySelectorAll('.cloud-provider-select option').length, 9);
      assert.equal(document.querySelector('.cloud-provider-select').selectedOptions[0].textContent, 'WebDAV');
      for (const label of ['服务器地址', '保存目录', '用户名', '应用密码', '同步密码']) assert.ok(field(label), label);
      assert.equal(field('同步密码').autocomplete, 'new-password');
      assert.equal(field('保存目录').value, 'covelet');
      for (const label of ['测试连接', '仅保存', '保存并同步']) assert.equal(setupButton(label).disabled, false, label);
      assert.equal(document.querySelector('.cloud-setup-steps'), null);
      assert.equal(setupButton('下一步'), undefined);
      assert.equal(setupButton('上一步'), undefined);
      assert.doesNotMatch(document.querySelector('.cloud-provider-select').textContent, /推荐|Beta/);
      assert.deepEqual(engine.permissions, []);
      assert.deepEqual(engine.tests, []);
      assert.deepEqual(engine.saves, []);
    } finally { await ui.close(); }
  });

  await t.test('each provider selection immediately replaces its fields and clears access and sync passwords', async () => {
    const ui = await fixture(false, { fresh: true });
    try {
      await connectionDraft();
      await fill('同步密码', 'draft sync password 123');
      const cases = [
        ['通用 S3', ['S3 服务地址', 'Bucket 名称', '地域', 'Access Key ID', 'Secret Access Key'], ['服务器地址', '用户名', 'Client ID']],
        ['Cloudflare R2', ['账户 API 地址', 'Bucket 名称', 'Access Key ID', 'Secret Access Key'], ['服务器地址', '用户名', '地域']],
        ['阿里云 OSS', ['Bucket 访问域名', 'Bucket 名称', '地域', 'Access Key ID', 'Secret Access Key'], ['账户 API 地址', '用户名']],
        ['GitHub', ['仓库所有者', '仓库名称', '分支', 'GitHub 访问令牌'], ['Bucket 名称', '服务器地址', 'Access Key ID']],
        ['GitLab', ['GitLab 服务地址', '项目 ID 或完整路径', '分支', 'GitLab 访问令牌'], ['仓库所有者', '仓库名称', 'Bucket 名称']],
        ['OneDrive', ['Client ID'], ['Bucket 名称', '地域', 'Secret Access Key']],
        ['Google Drive', [], ['Client ID', 'App Key', 'Bucket 名称', 'Secret Access Key']],
        ['Dropbox', ['App Key'], ['Client ID', 'Bucket 名称', 'Secret Access Key']],
        ['WebDAV', ['服务器地址', '用户名', '应用密码'], ['分支', 'GitLab 服务地址', 'Bucket 名称']],
      ];
      for (const [provider, present, absent] of cases) {
        await chooseStorage(provider);
        assert.equal(document.querySelector('.cloud-provider-select').selectedOptions[0].textContent, provider);
        for (const label of [...present, '保存目录', '同步密码']) assert.ok(field(label), provider + ': ' + label);
        for (const label of absent) assert.equal(field(label), undefined, provider + ': ' + label);
        assert.equal(field('同步密码').value, '');
        if (['OneDrive', 'Google Drive', 'Dropbox'].includes(provider)) {
          assert.ok(setupButton('授权 ' + provider));
          if (!field('访问令牌')) await click(setupButton('手动填写访问令牌'));
        }
        const credential = ['Secret Access Key', 'GitHub 访问令牌', 'GitLab 访问令牌', '应用密码', '访问令牌'].find(label => field(label));
        assert.equal(field(credential).value, '');
        await fill(credential, 'provider-specific-synthetic-secret');
        await fill('同步密码', 'draft sync password 123');
      }
      assert.equal(engine.permissions.length, 0, 'selection does not request access');
      assert.equal(engine.tests.length, 0, 'selection does not connect');
      assert.equal(engine.saves.length, 0, 'selection does not save');
    } finally { await ui.close(); }
  });

  await t.test('S3 virtual addressing tests the selected bucket origin and region', async () => {
    const ui = await fixture(false, { fresh: true });
    try {
      await chooseStorage('通用 S3');
      await fill('S3 服务地址', 'https://s3.eu-central-1.amazonaws.com'); await fill('Bucket 名称', 'private-sync');
      await fill('地域', 'eu-central-1'); await fill('Access Key ID', 'SYNTHETIC-ACCESS'); await fill('Secret Access Key', 'SYNTHETIC-SECRET');
      const style = document.querySelector('select.cloud-address-style');
      assert.equal(style.value, 'path');
      await act(async () => { style.value = 'virtual'; style.dispatchEvent(new dom.window.Event('change', { bubbles: true })); });
      await click(setupButton('测试连接'));
      assert.equal(engine.tests[0].profile.addressStyle, 'virtual');
      assert.equal(engine.tests[0].profile.region, 'eu-central-1');
      assert.deepEqual(engine.permissions, ['https://private-sync.s3.eu-central-1.amazonaws.com']);
    } finally { await ui.close(); }
  });

  for (const [provider, idField] of [['OneDrive', 'Client ID'], ['Google Drive', null], ['Dropbox', 'App Key']]) await t.test(provider + ' authorization remains unsaved, and manual tokens discard renewable credentials', async () => {
    const ui = await fixture(false, { fresh: true });
    try {
      await chooseStorage(provider);
      if (idField) await fill(idField, 'synthetic-public-client');
      await click(setupButton('授权 ' + provider));
      assert.equal(engine.oauthCalls.length, 1);
      assert.match(document.body.textContent, /已填写访问凭据/);
      assert.deepEqual(engine.saves, []); assert.deepEqual(engine.tests, []);
      assert.doesNotMatch(document.body.textContent, /SYNTHETIC-OAUTH/);
      await click(setupButton('测试连接'));
      assert.equal(engine.tests.at(-1).secrets.refreshToken, 'SYNTHETIC-OAUTH-REFRESH');
      assert.equal(engine.tests.at(-1).secrets.authMode, 'pkce');
      await click(setupButton('手动填写访问令牌'));
      assert.equal(field('访问令牌').value, 'SYNTHETIC-OAUTH-ACCESS');
      await fill('访问令牌', 'SYNTHETIC-MANUAL-TOKEN'); await click(setupButton('测试连接'));
      assert.equal(engine.tests.at(-1).secrets.token, 'SYNTHETIC-MANUAL-TOKEN');
      assert.equal(engine.tests.at(-1).secrets.refreshToken, '');
      assert.equal(engine.tests.at(-1).secrets.authMode, 'manual');
      if (idField) {
        await fill(idField, 'different-public-client');
        assert.equal(field('访问令牌').value, '', 'changing the authorization application clears access');
      }
      await chooseStorage('WebDAV'); await chooseStorage(provider);
      if (idField) assert.equal(field(idField).value, '');
      if (!field('访问令牌')) await click(setupButton('手动填写访问令牌'));
      assert.equal(field('访问令牌').value, '', 'provider changes clear every credential');
    } finally { await ui.close(); }
  });

  for (const outcome of ['CLOUD_OAUTH_CANCELLED', 'CLOUD_AUTH']) await t.test('authorization ' + outcome + ' preserves the draft without connection writes', async () => {
    const ui = await fixture(false, { fresh: true });
    try {
      await chooseStorage('OneDrive'); await fill('Client ID', 'synthetic-public-client');
      await fill('同步密码', 'retain draft synchronization password');
      engine.oauthError = Object.assign(Error('SYNTHETIC-PRIVATE-PROVIDER-ERROR'), { code: outcome });
      await click(setupButton('授权 OneDrive'));
      assert.equal(document.querySelector('.cloud-action-feedback').dataset.tone, outcome === 'CLOUD_OAUTH_CANCELLED' ? undefined : 'error');
      assert.doesNotMatch(document.body.textContent, /SYNTHETIC-PRIVATE-PROVIDER-ERROR/);
      assert.equal(field('同步密码').value, 'retain draft synchronization password');
      assert.equal(setupButton('授权 OneDrive').disabled, false);
      assert.deepEqual(engine.saves, []); assert.deepEqual(engine.tests, []);
      assert.doesNotMatch(document.body.textContent, /已填写访问凭据/);
    } finally { await ui.close(); }
  });

  for (const action of ['cancel', 'unmount']) await t.test('pending drive authorization is aborted on ' + action + ' and cannot publish late credentials', async () => {
    const ui = await fixture(false, { fresh: true });
    let release, closed = false;
    engine.oauthGate = new Promise(resolve => { release = resolve; });
    try {
      await chooseStorage('OneDrive'); await fill('Client ID', 'synthetic-public-client');
      await click(setupButton('授权 OneDrive'));
      assert.equal(engine.oauthCalls.length, 1);
      const signal = engine.oauthCalls[0].signal;
      assert.ok(signal); assert.equal(signal.aborted, false);
      assert.equal(document.querySelector('.cloud-provider-select').disabled, true, 'provider changes cannot race an authorization');
      if (action === 'cancel') await click(setupButton('取消授权'));
      else { await ui.close(); closed = true; }
      assert.equal(signal.aborted, true);
      await act(async () => release());
      assert.deepEqual(engine.saves, []); assert.deepEqual(engine.tests, []);
      if (!closed) {
        assert.doesNotMatch(document.body.textContent, /已填写访问凭据/);
        assert.equal(setupButton('授权 OneDrive').disabled, false);
      }
    } finally { release(); if (!closed) await ui.close(); }
  });

  await t.test('an unconfigured Google identity client keeps manual token entry available', async () => {
    const ui = await fixture(false, { fresh: true });
    try {
      engine.oauthConfigured = false;
      await chooseStorage('Google Drive');
      assert.equal(setupButton('授权 Google Drive').disabled, true);
      assert.match(document.body.textContent, /Google Client ID/);
      await click(setupButton('手动填写访问令牌')); await fill('访问令牌', 'SYNTHETIC-MANUAL-TOKEN');
      await click(setupButton('测试连接'));
      assert.equal(engine.tests[0].secrets.token, 'SYNTHETIC-MANUAL-TOKEN');
      assert.equal(engine.oauthCalls.length, 0);
    } finally { await ui.close(); }
  });

  for (const [provider, origin, allowed] of [
    ['OneDrive', 'https://tenant.sharepoint.com', true],
    ['OneDrive', 'https://public.files.1drv.com', true],
    ['OneDrive', 'https://untrusted.example.test', false],
    ['OneDrive', 'https://tenant.sharepoint.com.attacker.test', false],
    ['Dropbox', 'https://tenant.sharepoint.com', false],
  ]) await t.test(provider + ' download access remains limited to a recognized exact origin: ' + origin, async () => {
    const ui = await fixture(false, { fresh: true });
    try {
      await chooseStorage(provider);
      await fill(provider === 'OneDrive' ? 'Client ID' : 'App Key', 'synthetic-public-client');
      await click(setupButton('手动填写访问令牌')); await fill('访问令牌', 'SYNTHETIC-MANUAL-TOKEN');
      engine.testError = Object.assign(Error('请授权此存储服务的下载域名后重试。'), { code: 'CLOUD_PERMISSION', downloadOrigin: origin });
      await click(setupButton('测试连接'));
      engine.permissions = [];
      const grant = setupButton('授权下载域名');
      if (allowed) {
        assert.ok(grant); assert.equal(grant.title, origin);
        await click(grant);
        assert.deepEqual(engine.permissions, [origin]);
        assert.match(document.body.textContent, /下载域名已授权，请重试同步/);
      } else {
        assert.equal(grant, undefined);
        assert.deepEqual(engine.permissions, []);
      }
      assert.deepEqual(engine.saves, []); assert.equal(engine.tests.length, 1, 'granting download access does not retry automatically');
    } finally { await ui.close(); }
  });

  await t.test('connection tests need no sync password and edits invalidate displayed proof', async () => {
    const ui = await fixture(false, { fresh: true });
    const passed = () => /连接通过，可读取目录/.test(document.querySelector('.cloud-action-feedback').textContent);
    try {
      await connectionDraft();
      await click(setupButton('测试连接'));
      assert.equal(passed(), true);
      assert.equal(field('同步密码').value, '');
      assert.equal(engine.tests.length, 1);
      assert.equal(engine.tests[0].secrets.username, 'synthetic-user');
      assert.deepEqual(engine.permissions, ['https://dav.example.test']);
      assert.deepEqual(engine.saves, []);
      await fill('保存目录', 'changed-directory');
      assert.equal(passed(), false, 'directory edit clears test result');
      await click(setupButton('测试连接'));
      assert.equal(passed(), true);
      await fill('应用密码', 'changed-synthetic-password');
      assert.equal(passed(), false, 'credential edit clears test result');
      await click(setupButton('测试连接'));
      assert.equal(passed(), true);
      await chooseStorage('GitHub');
      assert.equal(passed(), false, 'provider change clears test result');
      assert.equal(engine.tests.length, 3);
      assert.equal(engine.tests[2].profile.prefix, 'changed-directory');
      assert.equal(engine.tests[2].secrets.appPassword, 'changed-synthetic-password');
    } finally { await ui.close(); }
  });

  for (const firstSync of [false, true]) await t.test((firstSync ? 'save and sync' : 'save only') + ' accepts a complete form without a prior connection test', async () => {
    const ui = await fixture(false, { fresh: true });
    try {
      await connectionDraft();
      await fill('同步密码', 'short');
      await click(setupButton(firstSync ? '保存并同步' : '仅保存'));
      assert.match(document.body.textContent, /至少需要 12 个字符/);
      assert.deepEqual(engine.permissions, []);
      assert.deepEqual(engine.saves, []);
      await fill('同步密码', 'synthetic sync password 123');
      await click(setupButton(firstSync ? '保存并同步' : '仅保存'));
      assert.equal(document.querySelector('.cloud-provider-select'), null, 'saving returns to connection management');
      assert.equal(engine.tests.length, 0);
      assert.equal(engine.saves.length, 1);
      assert.equal(engine.saves[0].profile.endpoint, 'https://dav.example.test/dav/');
      assert.equal(engine.saves[0].secrets.appPassword, 'synthetic-access-password');
      assert.equal(engine.saves[0].password, 'synthetic sync password 123');
      assert.deepEqual(engine.saves[0].options, { autoSync: false });
      assert.deepEqual(engine.permissions, ['https://dav.example.test']);
      assert.equal(engine.syncs, firstSync ? 1 : 0);
      assert.equal(document.querySelectorAll('input[type=password]').length, 0, 'save clears secret fields');
    } finally { await ui.close(); }
  });

  await t.test('cancel restores the saved connection and discards edited secrets and password', async () => {
    const ui = await fixture(false);
    try {
      await click(setupButton('修改配置'));
      await chooseStorage('GitHub');
      await fill('仓库所有者', 'changed-owner');
      await fill('GitHub 访问令牌', 'discard-this-token');
      await fill('同步密码', 'discard sync password 123');
      await click(setupButton('取消修改'));
      assert.equal(document.querySelector('.cloud-provider-select'), null);
      assert.match(document.querySelector('.cloud-sync-target').textContent, /dav\.example\.test\/dav\/qa/);
      assert.deepEqual(engine.saves, []);
      await click(setupButton('修改配置'));
      assert.equal(document.querySelector('.cloud-provider-select').selectedOptions[0].textContent, 'WebDAV');
      assert.equal(field('服务器地址').value, 'https://dav.example.test/dav/');
      assert.equal(field('保存目录').value, 'qa');
      assert.equal(field('用户名').value, '');
      assert.equal(field('应用密码').value, '');
      assert.equal(field('同步密码').value, '');
      await chooseStorage('GitHub');
      assert.equal(field('GitHub 访问令牌').value, '');
    } finally { await ui.close(); }
  });

  for (const side of ['local', 'remote', 'merged']) {
    await t.test('choosing ' + side + ' applies one record plan and publishes with normal sync', async () => {
      const ui = await fixture(false);
      let release;
      engine.gate = new Promise(resolve => { release = resolve; });
      try {
        assert.equal(document.querySelectorAll('[role="group"][aria-label="合并同步记录"]').length, 1);
        assert.equal(group().closest('[data-sync-run-id]').dataset.syncRunId, 'run-1');
        assert.match(group().closest('[data-sync-run-id]').textContent, /有冲突/);
        assert.ok(button('预览合并'));
        assert.equal(button('以本地为准'), undefined);
        assert.equal(button('以云端为准'), undefined);
        assert.doesNotMatch(document.body.textContent, /private\.example|网站图标/);
        await click(button('预览合并'));
        assert.equal(engine.previews, 1);
        assert.deepEqual(engine.choices, [], 'preview does not apply content');
        assert.match(group().textContent, /两侧都改了/);
        assert.match(group().textContent, /仅一边改了/);
        assert.match(group().textContent, /一边删了/);
        const select = group().querySelector('[aria-label="Shared note：保留方式"]');
        await act(async () => { select.value = side; select.dispatchEvent(new dom.window.Event('change', { bubbles: true })); });
        await click(button('应用合并'));
        assert.deepEqual(engine.choices, [{ token: 'preview-1', choices: { 'note-1': side } }]);
        assert.notEqual(ui.busy.at(-1), true, 'background work must not leave page-wide busy state');
        await act(async () => release());
        assert.equal(group(), null, 'completed resolution removes the active choice');
        assert.equal(document.querySelectorAll('[data-sync-run-id]').length, 2);
        assert.equal(engine.syncs, 1, 'publish once with ordinary sync');
        assert.ok(button('撤销上次合并', document));
        await click(button('撤销上次合并', document));
        assert.equal(engine.undo, 1);
        assert.equal(engine.syncs, 2);
        assert.equal(button('撤销上次合并', document), undefined);
      } finally { release(); await ui.close(); }
    });
  }

  await t.test('hidden mode clears preview contents and blocks stale apply handlers', async () => {
    const ui = await fixture(false);
    try {
      await click(button('预览合并'));
      const stale = button('应用合并');
      await ui.render(true);
      assert.equal(button('应用合并'), undefined);
      assert.doesNotMatch(document.body.textContent, /Shared note|this device|unique/);
      await act(async () => { stale.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true })); });
      assert.deepEqual(engine.choices, []);
      await click(button('解锁隐藏内容', document));
      assert.equal(ui.unlocks, 1);
      await ui.render(false);
      assert.ok(button('预览合并'));
      assert.equal(button('应用合并'), undefined);
    } finally { await ui.close(); }
  });

  await t.test('older unresolved conflicts without a history row still offer merge preview', async () => {
    const ui = await fixture(false, { legacy: true });
    try {
      assert.equal(document.querySelectorAll('[role="group"][aria-label="合并同步记录"]').length, 1);
      assert.ok(button('预览合并'));
    } finally { await ui.close(); }
  });

  for (const invalidation of ['privacy', 'lock']) await t.test('a delayed preview stays invalid after ' + invalidation + ' toggles back', async () => {
    const ui = await fixture(false);
    let release;
    engine.previewGate = new Promise(resolve => { release = resolve; });
    try {
      await click(button('预览合并'));
      if (invalidation === 'privacy') { await ui.render(true); await ui.render(false); }
      else {
        await act(async () => engine.update({ unlocked: false }));
        await act(async () => engine.update({ unlocked: true }));
      }
      await act(async () => release());
      assert.equal(button('应用合并'), undefined);
      assert.doesNotMatch(document.body.textContent, /Shared note|this device|unique/);
      assert.deepEqual(engine.choices, []);
    } finally { release(); await ui.close(); }
  });

  await t.test('recovery discovery failures offer a retry instead of hiding undo silently', async () => {
    const ui = await fixture(false);
    try {
      engine.recoveryError = true;
      await act(async () => engine.update({ phase: 'conflict' }));
      assert.match(document.body.textContent, /恢复前副本暂时无法读取/);
      engine.recoveryError = false; engine.recovery = true;
      await click(button('重试', document));
      assert.doesNotMatch(document.body.textContent, /恢复前副本暂时无法读取/);
      assert.ok(button('撤销上次合并', document));
    } finally { await ui.close(); }
  });

  await t.test('pagination retains choices from an earlier page', async () => {
    const ui = await fixture(false);
    try {
      engine.rows = Array.from({ length: 51 }, (_, index) => ({ id: 'row-' + index, label: 'Row ' + index, status: 'one', choice: 'merged', local: index, merged: index }));
      await click(button('预览合并'));
      assert.equal(group().querySelectorAll('[data-merge-row-id]').length, 50);
      const first = group().querySelector('select');
      await act(async () => { first.value = 'local'; first.dispatchEvent(new dom.window.Event('change', { bubbles: true })); });
      await click(button('下一页'));
      assert.equal(group().querySelectorAll('[data-merge-row-id]').length, 1);
      await click(button('应用合并'));
      assert.deepEqual(engine.choices, [{ token: 'preview-1', choices: { 'row-0': 'local' } }]);
    } finally { await ui.close(); }
  });

  await t.test('password change is disabled until current conflicts are handled', async () => {
    const ui = await fixture(false);
    try {
      assert.equal(button('修改同步密码', document).disabled, true);
      assert.equal(button('更新同步密码', document), undefined);
      assert.deepEqual(engine.passwordChanges, []);
    } finally { await ui.close(); }
  });

  await t.test('password change validates locally, locks after success, and requires a new explicit unlock', async () => {
    const ui = await fixture(false);
    const oldPassword = 'old sync password 123', newPassword = 'new sync password 456';
    let release;
    try {
      await act(async () => engine.update({ phase: 'saved', conflicts: 0 }));
      await click(button('修改同步密码', document));
      assert.match(document.body.textContent, /其他设备需用新密码重新解锁/);
      assert.match(document.body.textContent, /已下载的副本不受影响/);
      assert.match(document.body.textContent, /备份文件的密码需要单独设置/);
      await fill('当前同步密码', oldPassword);
      await fill('新同步密码', 'short');
      await fill('确认新同步密码', 'short');
      await click(button('更新同步密码', document));
      assert.deepEqual(engine.passwordChanges, []);
      await fill('新同步密码', newPassword);
      await fill('确认新同步密码', 'a different long password');
      await click(button('更新同步密码', document));
      assert.match(document.body.textContent, /两次输入的新同步密码不一致/);
      assert.deepEqual(engine.passwordChanges, []);
      await fill('确认新同步密码', newPassword);
      engine.gate = new Promise(resolve => { release = resolve; });
      await click(button('更新同步密码', document));
      assert.deepEqual(engine.passwordChanges, [{ currentPassword: oldPassword, newPassword }]);
      assert.equal(button('更新同步密码', document).disabled, true);
      await act(async () => release());
      assert.equal(button('更新同步密码', document), undefined);
      assert.ok(button('解锁', document));
      assert.deepEqual(engine.unlockAttempts, [], 'success never automatically unlocks with the new password');
      assert.equal(document.querySelectorAll('input[type=password]').length, 1);
      assert.equal(document.querySelector('input[type=password]').value, '');
      assert.match(document.body.textContent, /请用新密码重新解锁/);
      await fill('同步密码', newPassword);
      await act(async () => document.querySelector('form').dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true })));
      assert.deepEqual(engine.unlockAttempts, [{ secrets: undefined, password: newPassword }]);
      assert.ok(button('修改同步密码', document));
    } finally { release?.(); await ui.close(); }
  });

  await t.test('cancel and an external lock clear password change drafts', async () => {
    const ui = await fixture(false);
    try {
      await act(async () => engine.update({ phase: 'saved', conflicts: 0 }));
      await click(button('修改同步密码', document));
      await fill('当前同步密码', 'current password 123');
      await fill('新同步密码', 'new password 456');
      await click(button('取消', document));
      await click(button('修改同步密码', document));
      assert.ok([...document.querySelectorAll('.cloud-password-change input')].every(input => input.value === ''));
      await fill('当前同步密码', 'current password 123');
      await act(async () => engine.update({ phase: 'locked', unlocked: false }));
      await act(async () => engine.update({ phase: 'idle', unlocked: true }));
      await click(button('修改同步密码', document));
      assert.ok([...document.querySelectorAll('.cloud-password-change input')].every(input => input.value === ''));
      assert.deepEqual(engine.passwordChanges, []);
    } finally { await ui.close(); }
  });

  await t.test('a stale device can explicitly re-enter credentials and unlock without reconfiguring', async () => {
    const ui = await fixture(false);
    const newPassword = 'new device sync password 123';
    try {
      await act(async () => engine.update({ phase: 'locked', unlocked: false, conflicts: 0 }));
      assert.equal([...document.querySelectorAll('label')].some(label => label.textContent.trim() === '用户名'), false);
      engine.unlockError = Object.assign(new Error('无法解锁本机保存的访问凭据，请检查同步密码。'), { code: 'CLOUD_CREDENTIAL_UNLOCK' });
      await fill('同步密码', newPassword);
      await act(async () => document.querySelector('form').dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true })));
      assert.deepEqual(engine.unlockAttempts, [{ secrets: undefined, password: newPassword }]);
      await click(button('重新填写访问凭据', document));
      await fill('用户名', 'synthetic-user');
      await fill('应用密码', 'synthetic-access-password');
      await fill('同步密码', newPassword);
      engine.unlockError = null;
      await act(async () => document.querySelector('form').dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true })));
      assert.equal(engine.unlockAttempts.length, 2);
      assert.equal(engine.unlockAttempts[1].password, newPassword);
      assert.equal(engine.unlockAttempts[1].secrets.username, 'synthetic-user');
      assert.equal(engine.unlockAttempts[1].secrets.appPassword, 'synthetic-access-password');
      assert.equal(button('重新填写访问凭据', document), undefined);
      assert.equal(document.querySelectorAll('input[type=password]').length, 0);
    } finally { await ui.close(); }
  });
});

test('record merge UI strings have translations in every packaged language', async () => {
  const source = await readFile(new URL('../components/CloudSyncSettings.jsx', import.meta.url), 'utf8');
  const keys = [...source.matchAll(/tr\(['"]([^'"]*(?:合并|两侧|一边|保留方式|保留本机|保留云端|这条记录|新同步密码|修改同步密码|当前同步密码|更新同步密码|密码修改未完成|其他设备需用新密码|重新填写访问凭据)[^'"]*)['"]/g)].map(match => match[1]);
  keys.push('同步密码已更换，请使用新密码并在需要时重新填写存储访问凭据。', '请先完成同步并处理冲突，再修改同步密码。', '密码更换尚未完成，请使用新密码解锁以继续。', '此存储服务不支持安全更换同步密码，本机和云端数据已保留。');
  assert.ok(keys.length >= 15);
  for (const key of keys) for (const { value: language } of LANGUAGES.filter(item => item.value !== 'zh-CN')) {
    assert.equal(typeof catalog[key]?.[language], 'string', language + ': ' + key);
    assert.ok(catalog[key][language].trim());
  }
});
