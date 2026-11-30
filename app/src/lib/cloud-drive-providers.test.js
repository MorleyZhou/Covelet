import assert from 'node:assert/strict';
import test from 'node:test';
import { dropboxFixture, googleFixture, oneDriveFixture } from '../../tests/fixtures/cloud-drive.mjs';
import { createHash } from 'node:crypto';
import { createDriveProvider, driveCloudOrigins, isDriveDownloadOrigin, isDriveProviderError, validateDriveConfig } from './cloud-drive-providers.js';

const encoder = new TextEncoder();
const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');
const signer = { sha256: async (bytes) => digest(bytes) };
const payload = encoder.encode('{"encrypted":"synthetic sealed bytes"}');
const actor = 'a'.repeat(32), nameOf = (bytes = payload, clock = 1) => `covelet-${actor}-${clock}-${digest(bytes)}.json`;
const reply = (data, status = 200, headers) => new Response(typeof data === 'string' || data instanceof Uint8Array ? data : JSON.stringify(data), { status, headers });
const profile = (provider, prefix = 'covelet/all-data-v1') => ({ provider, prefix });
const options = (fetcher, patch = {}) => ({ fetcher, signer, beforeRequest: async () => {}, hasPermission: async () => true, ...patch });

test('drive profiles and exact origin boundaries reject traversal, credential URLs and Microsoft lookalikes', () => {
  assert.deepEqual(validateDriveConfig({ provider: 'gdrive', clientId: 'example.apps.googleusercontent.com' }), { provider: 'gdrive', prefix: 'covelet', clientId: 'example.apps.googleusercontent.com' });
  assert.deepEqual(driveCloudOrigins(profile('dropbox')), ['https://api.dropboxapi.com', 'https://content.dropboxapi.com']);
  for (const prefix of ['../other', 'a//b', 'a/..', 'a\\b', 'a#b', 'a?b', 'a/%2e', 'a/end.', '']) assert.throws(() => validateDriveConfig(profile('onedrive', prefix)), { code: 'CLOUD_INVALID_CONFIG' });
  for (const origin of ['https://evil.files.1drv.com.evil.test', 'https://files.1drv.com', 'https://user:secret@download.files.1drv.com', 'http://download.files.1drv.com', 'https://download.files.1drv.com/path', 'https://download.files.1drv.com?x=1', 'https://download.files.1drv.com:444']) assert.equal(isDriveDownloadOrigin(origin), false, origin);
  assert(isDriveDownloadOrigin('https://download.files.1drv.com')); assert(isDriveDownloadOrigin('https://tenant.sharepoint.com'));
  for (const token of ['', undefined, 'token\nsecret', 'contains whitespace']) assert.throws(() => createDriveProvider(profile('gdrive'), { token }, options(async () => reply({}), { getAccessToken: async () => 'valid' })), { code: 'CLOUD_CREDENTIALS' });
});

for (const [provider, fixture] of [['dropbox', dropboxFixture], ['gdrive', googleFixture], ['onedrive', oneDriveFixture]]) {
  test(`${provider} transfers digest-checked immutable encrypted snapshots without cookies or redirects`, async () => {
    const f = fixture(), transport = createDriveProvider(profile(provider), { token: 'token' }, options(f.fetcher));
    await transport.testConnection(); assert.deepEqual(await transport.list(), []);
    await transport.write(nameOf(), payload); assert.deepEqual(await transport.read(nameOf()), payload);
    assert.deepEqual(await transport.list(), [{ name: nameOf(), size: payload.length }]);
    const writes = () => f.calls.filter(({ init, url }) => url.pathname.endsWith('/upload') || url.pathname.startsWith('/upload/') || init.method === 'PUT').length;
    const before = writes(); await transport.write(nameOf(), payload); assert.equal(writes(), before, 'identical content is idempotent without another write');
    for (const { init } of f.calls) { assert.equal(init.credentials, 'omit'); assert.equal(init.referrerPolicy, 'no-referrer'); assert.equal(init.redirect, 'error'); assert.equal(init.cache, 'no-store'); }
    assert.equal(transport.pruneIndexes, undefined); assert.equal(transport.remove, undefined);
  });

  test(`${provider} refuses a locally mismatched hash without making requests`, async () => {
    const f = fixture(), transport = createDriveProvider(profile(provider), { token: 'token' }, options(f.fetcher));
    await assert.rejects(transport.write(nameOf(), encoder.encode('different bytes')), { code: 'CLOUD_INTEGRITY' });
    assert.equal(f.calls.length, 0);
  });
}

test('Dropbox reconciles a lost create response and strict concurrent name conflicts without overwrites', async () => {
  const f = dropboxFixture({ loseResponse: true }), transport = createDriveProvider(profile('dropbox'), { token: 'token' }, options(f.fetcher));
  await transport.write(nameOf(), payload); assert.deepEqual(await transport.read(nameOf()), payload);
  const corrupt = encoder.encode('corrupt competing payload'), raced = dropboxFixture({ race: corrupt });
  const competitor = createDriveProvider(profile('dropbox'), { token: 'token' }, options(raced.fetcher));
  await assert.rejects(competitor.write(nameOf(), payload), { code: 'CLOUD_CONFLICT' });
  assert.deepEqual(raced.files.get(`/covelet/all-data-v1/${nameOf()}`), corrupt);
});

test('Google Drive deduplicates identical names by bytes, rejects corrupt duplicates and never updates files', async () => {
  const f = googleFixture({ loseResponse: true }), transport = createDriveProvider(profile('gdrive'), { token: 'token' }, options(f.fetcher));
  await transport.write(nameOf(), payload); f.add('second-copy', nameOf(), payload);
  assert.equal((await transport.list()).length, 1); assert.deepEqual(await transport.read(nameOf()), payload);
  f.add('foreign-copy', nameOf(), encoder.encode('corrupt'));
  await assert.rejects(transport.read(nameOf()), { code: 'CLOUD_CONFLICT' });
  await assert.rejects(transport.list(), { code: 'CLOUD_CONFLICT' });
  assert(f.calls.every(({ init }) => !['PATCH', 'DELETE', 'PUT'].includes(init.method)));
  assert.equal(transport.createPasswordEpoch, undefined, 'Drive does not provide atomic name-based creation');
});

test('Google Drive notices a different concurrent same-name create and preserves both remote files', async () => {
  const f = googleFixture({ race: encoder.encode('different') }), transport = createDriveProvider(profile('gdrive'), { token: 'token' }, options(f.fetcher));
  await assert.rejects(transport.write(nameOf(), payload), { code: 'CLOUD_CONFLICT' });
  assert.equal(f.files.size, 2); assert.equal([...f.files.values()].filter((file) => equalBytes(file.bytes, payload)).length, 1);
});
const equalBytes = (a, b) => Buffer.from(a).equals(Buffer.from(b));

test('OneDrive downloads require an exact Microsoft CDN grant and never expose signed URLs or bearer tokens', async () => {
  const f = oneDriveFixture(); f.items.set('saved', { id: 'saved', parent: 'indexes', name: nameOf(), file: {}, size: payload.length, bytes: payload });
  let grant = false;
  const allowed = async (origin) => origin === 'https://graph.microsoft.com' || grant;
  const transport = createDriveProvider(profile('onedrive'), { token: 'token' }, options(f.fetcher, { hasPermission: allowed,
    beforeRequest: async (origin) => { if (!await allowed(origin)) throw Object.assign(Error('owner permission guard'), { code: 'CLOUD_PERMISSION' }); } }));
  await assert.rejects(transport.read(nameOf()), (cause) => { assert(isDriveProviderError(cause)); assert.equal(cause.code, 'CLOUD_DOWNLOAD_PERMISSION'); assert.equal(cause.downloadOrigin, 'https://download.files.1drv.com'); assert(!JSON.stringify(cause).includes('preauth-secret')); return true; });
  assert(f.calls.every(({ url }) => url.origin === 'https://graph.microsoft.com'));
  grant = true; assert.deepEqual(await transport.read(nameOf()), payload);
  assert(f.calls.filter(({ url }) => url.hostname === 'download.files.1drv.com').every(({ init }) => init.headers.authorization === undefined));
});

test('OneDrive refuses pagination outside the fixed Graph directory before sending bearer credentials', async () => {
  for (const nextLink of ['https://evil.test/steal', 'https://graph.microsoft.com/v1.0/me/drive/items/other/children?$skiptoken=x']) {
    const f = oneDriveFixture({ nextLink }), transport = createDriveProvider(profile('onedrive'), { token: 'token' }, options(f.fetcher));
    await assert.rejects(transport.list(), { code: 'CLOUD_INVALID_RESPONSE' });
    assert(f.calls.every(({ url }) => url.origin === 'https://graph.microsoft.com' && !url.pathname.includes('/other/')));
  }
});

test('OneDrive and Dropbox password controls use immutable sibling paths and preserve existing control bytes', async () => {
  const bytes = encoder.encode(JSON.stringify({ format: 'covelet-password-epoch', version: 1, previous: null, next: 'b'.repeat(32), proof: 'sealed' }));
  for (const [provider, fixture] of [['dropbox', dropboxFixture], ['onedrive', oneDriveFixture]]) {
    const f = fixture(), transport = createDriveProvider(profile(provider), { token: 'token' }, options(f.fetcher));
    assert.equal(await transport.readPasswordEpoch(), null); await transport.createPasswordEpoch(bytes); assert.deepEqual(await transport.readPasswordEpoch(), bytes);
    await transport.createPasswordEpoch(bytes);
    await assert.rejects(transport.createPasswordEpoch(encoder.encode(new TextDecoder().decode(bytes).replace('sealed', 'other'))), { code: 'CLOUD_CONFLICT' });
    assert.deepEqual(await transport.readPasswordEpoch(), bytes);
    await transport.ensurePasswordEpochDirectory('c'.repeat(32));
  }
});

test('every request checks current permission and locks after token renewal; service errors stay sanitized', async () => {
  let calls = 0, locked = false;
  const transport = createDriveProvider(profile('dropbox'), { token: 'token' }, options(async () => { calls++; return reply({}); }, {
    getAccessToken: async () => { locked = true; return 'token'; },
    beforeRequest: async () => { if (locked) throw Object.assign(Error('secret from owner'), { code: 'CLOUD_LOCKED' }); },
  }));
  await assert.rejects(transport.testConnection(), { code: 'CLOUD_LOCKED' }); assert.equal(calls, 0);
  const forbidden = createDriveProvider(profile('gdrive'), { token: 'token' }, options(async () => reply('<html>private account and secret</html>', 401)));
  await assert.rejects(forbidden.list(), (cause) => cause.code === 'CLOUD_AUTH' && isDriveProviderError(cause) && !cause.message.includes('secret'));
});

test('redirects, advertised oversized bodies, stalled requests and repeated pagination fail closed', async () => {
  const oversized = createDriveProvider(profile('gdrive'), { token: 'token' }, options(async () => reply('{}', 200, { 'content-length': String(2 * 1024 * 1024) })));
  await assert.rejects(oversized.list(), { code: 'CLOUD_LIMIT' });
  const redirect = createDriveProvider(profile('gdrive'), { token: 'token' }, options(async () => ({ redirected: true })));
  await assert.rejects(redirect.list(), { code: 'CLOUD_REDIRECT' });
  const stalled = createDriveProvider(profile('gdrive'), { token: 'token' }, options(() => new Promise(() => {}), { timeoutMs: 10 }));
  await assert.rejects(stalled.list(), { code: 'CLOUD_TIMEOUT' });
  const loop = createDriveProvider(profile('gdrive'), { token: 'token' }, options(async () => reply({ files: [], nextPageToken: 'again' })));
  await assert.rejects(loop.list(), { code: 'CLOUD_INVALID_RESPONSE' });
});
