import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, webcrypto } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { dropboxFixture, googleFixture, oneDriveFixture } from '../../tests/fixtures/cloud-drive.mjs';
import { createCloudProvider } from './cloud-providers.js';
import { createCloudSync } from './cloud-sync.js';
import { createLocalData } from './local-data.js';
import { createEmptyState } from './model.js';
import { createSyncWasm } from './sync-wasm.js';

const clone = (value) => structuredClone(value), encoder = new TextEncoder(), decoder = new TextDecoder();
const signer = await createSyncWasm(await readFile(new URL('../wasm/sync-core.wasm', import.meta.url)));
const secrets = { token: 'SYNTHETIC-DRIVE-SESSION-TOKEN', authMode: 'manual' }, password = 'synthetic drive full-data password';
const NAV = 'owntab.local.v1', TOOLS = 'covelet.tools.v1', SYNC = 'covelet.data-sync.v1';
const key = 'covelet.drive-integration.v1';
const emptyTools = () => ({ version: 3, revision: 0, notes: [], reading: [], snapshots: [], trash: [] });
const note = (id, body) => ({ id, title: id, body, revision: 1, createdAt: 1, updatedAt: 2, pinned: false });
const sha = (value) => createHash('sha256').update(value).digest('hex');
let serial = 0;

function memory(initial = null) {
  let value = clone(initial);
  return { async read() { return clone(value); }, async write(next) { value = clone(next); }, async clear() { value = null; } };
}
function backend() {
  const records = new Map(); let key;
  return {
    getKey: async () => key, ensureKey: async (candidate) => key ||= candidate,
    get: async (id) => clone(records.get(id)),
    entries: async (space) => [...records.values()].filter((record) => space === undefined || record.space === space).map(clone),
    put: async (values) => { for (const record of values) records.set(record.id, clone(record)); },
    remove: async (ids) => { for (const id of ids) records.delete(id); },
    commit: async (values, ids) => {
      const next = new Map(records); for (const id of ids) next.delete(id); for (const record of values) next.set(record.id, clone(record));
      records.clear(); for (const [id, record] of next) records.set(id, record);
    },
  };
}

function service(provider) {
  const fixture = ({ dropbox: dropboxFixture, gdrive: googleFixture, onedrive: oneDriveFixture })[provider]({ token: secrets.token });
  const attempts = []; let failWrites = false;
  const fetcher = async (value, init) => {
    const url = new URL(value);
    const write = url.pathname.endsWith('/upload') || url.pathname === '/upload/drive/v3/files' || init.method === 'PUT';
    if (write) {
      let name, bytes;
      if (provider === 'dropbox') { name = JSON.parse(init.headers['dropbox-api-arg']).path.split('/').at(-1); bytes = new Uint8Array(init.body); }
      else if (provider === 'onedrive') { name = decodeURIComponent(url.pathname.split('/').at(-2).replace(/:$/u, '')); bytes = new Uint8Array(init.body); }
      else {
        const source = Buffer.from(await init.body.arrayBuffer()), boundary = init.headers['content-type'].split('boundary=')[1];
        const headEnd = source.indexOf('\r\n\r\n') + 4, metadataEnd = source.indexOf(`\r\n--${boundary}`, headEnd);
        name = JSON.parse(source.subarray(headEnd, metadataEnd).toString('utf8')).name;
        const start = source.indexOf('\r\n\r\n', metadataEnd) + 4, end = source.lastIndexOf(`\r\n--${boundary}--`);
        bytes = new Uint8Array(source.subarray(start, end));
      }
      attempts.push({ name, bytes }); if (failWrites) return new Response('{}', { status: 503 });
    }
    return fixture.fetcher(value, init);
  };
  const objects = () => provider === 'dropbox' ? [...fixture.files].map(([path, bytes]) => ({ name: path.split('/').at(-1), bytes }))
    : provider === 'gdrive' ? [...fixture.files.values()] : [...fixture.items.values()].filter((item) => item.file);
  return { provider, profile: { provider, prefix: 'covelet' }, fixture, attempts, objects,
    factory: (profile, suppliedSecrets, suppliedOptions) => createCloudProvider(profile, suppliedSecrets, { ...suppliedOptions, fetcher }),
    set failWrites(value) { failWrites = value; },
  };
}

function device(cloud, actor, { cdnGranted = true } = {}) {
  const storage = createLocalData({ backend: backend(), crypto: webcrypto, databaseName: `drive-integration-${++serial}`,
    legacyLocal: null, localStorage: null, broadcastChannel: null, locks: null });
  const { localData } = storage, sessionStore = memory(), grants = new Set(cdnGranted ? ['https://download.files.1drv.com'] : []);
  const recordStore = (key) => ({ async read() { return (await localData.get(key))[key] ?? null; }, async write(value) { await localData.set({ [key]: value }); } });
  const stateStore = {
    async loadState() { return (await localData.get(NAV))[NAV]?.state || createEmptyState(); },
    async saveState(next, expectedRevision) {
      const previous = (await localData.get(NAV))[NAV]?.state || createEmptyState();
      if (previous.revision !== expectedRevision) throw Object.assign(Error('synthetic revision conflict'), { code: 'REVISION_CONFLICT' });
      const state = { ...clone(next), revision: expectedRevision + 1 };
      await localData.set({ [NAV]: { version: 1, state, snapshots: [previous] } }); return state;
    },
    subscribeState(listener) { return localData.subscribe((changes) => { if (changes[NAV]) listener(changes[NAV].newValue?.state || createEmptyState()); }); },
  };
  const toolsStore = {
    async loadPersonalTools() { return (await localData.get(TOOLS))[TOOLS] || emptyTools(); },
    async applySyncedPersonalTools(value, { expectedRevision }) {
      const previous = await toolsStore.loadPersonalTools(); if (previous.revision !== expectedRevision) throw Object.assign(Error('synthetic revision conflict'), { code: 'REVISION_CONFLICT' });
      const next = { ...previous, ...clone(value), revision: previous.revision + 1 }; await localData.set({ [TOOLS]: next }); return next;
    },
    subscribePersonalTools(listener) { return localData.subscribe((changes) => { if (changes[TOOLS]) listener(changes[TOOLS].newValue || emptyTools()); }); },
  };
  const api = createCloudSync({ stateStore, toolsStore, configStore: recordStore('covelet.cloud.local.v1'), sessionStore,
    toolSyncStore: recordStore('covelet.tools.cloud.v1'), snapshotStore: storage.syncDataStore,
    fullHistoryStore: recordStore('covelet.data-sync.runs.v1'), fullPendingStore: storage.createEncryptedStore('full-data-pending'),
    providerFactory: cloud.factory, signer, crypto: webcrypto, uuid: () => actor.repeat(32), locks: null,
    hasPermission: async (origin) => ['https://graph.microsoft.com', 'https://www.googleapis.com', 'https://api.dropboxapi.com', 'https://content.dropboxapi.com'].includes(origin) || grants.has(origin),
    eventWindow: null, eventDocument: null });
  return { ...storage, api, stateStore, sessionStore, grants };
}
const valueOf = async (subject, key) => (await subject.localData.get(key))[key];
const configure = (subject, cloud, phrase = password) => subject.api.saveCloudSyncSettings(cloud.profile, secrets, phrase);
const saved = async (subject) => { const result = await subject.api.syncCloudNow(); assert.equal(result.phase, 'saved', `${result.code}: ${result.message}`); return result; };

for (const provider of ['onedrive', 'gdrive', 'dropbox']) {
  test(`${provider} real encrypted full-data facade exchanges notes/blobs, holds conflicts, and retries exact pending ciphertext`, async () => {
    const cloud = service(provider), a = device(cloud, 'a'), b = device(cloud, 'b');
    try {
      const navigation = createEmptyState(); navigation.entries.push({ id: 'drive-site', type: 'site', name: 'Original', url: 'https://example.test/', groupId: 'group-home', parentId: null, icon: { kind: 'letter', value: 'O' }, order: 0 });
      const binary = new Uint8Array(650 * 1024).map((_, index) => index % 251);
      await a.localData.set({ [NAV]: { version: 1, state: navigation, snapshots: [] }, [TOOLS]: { ...emptyTools(), revision: 1, notes: [note('private-note', 'PRIVATE-DRIVE-NOTE')] }, [key]: { body: 'initial' } });
      await a.createEncryptedStore('drive-fixture-blob').set('binary', { blob: new Blob([binary], { type: 'application/octet-stream' }) });
      await configure(a, cloud); await configure(b, cloud); await saved(a); await saved(b); await saved(a);
      assert.equal((await valueOf(b, NAV)).state.entries[0].name, 'Original'); assert.equal((await valueOf(b, TOOLS)).notes[0].body, 'PRIVATE-DRIVE-NOTE');
      assert.deepEqual(new Uint8Array(await (await b.createEncryptedStore('drive-fixture-blob').get('binary')).blob.arrayBuffer()), binary);
      for (const item of cloud.objects()) assert.doesNotMatch(decoder.decode(item.bytes), /PRIVATE-DRIVE-NOTE|SYNTHETIC-DRIVE-SESSION-TOKEN|synthetic drive full-data password/);
      const edited = await b.stateStore.loadState(); edited.entries[0].name = 'Edited on B'; await b.stateStore.saveState(edited, edited.revision); await saved(b); await saved(a);
      assert.equal((await valueOf(a, NAV)).state.entries[0].name, 'Edited on B');
      await a.localData.remove(key); await b.localData.set({ [key]: { body: 'offline B edit' } }); await saved(a);
      assert.equal((await b.api.syncCloudNow()).phase, 'conflict'); assert.equal((await valueOf(b, key)).body, 'offline B edit');
      assert.equal((await b.api.resolveCloudSyncConflicts('local')).phase, 'saved'); await saved(a); assert.equal((await valueOf(a, key)).body, 'offline B edit');
      await b.localData.set({ 'covelet.drive-retry.v1': { body: 'retry data must survive' } }); cloud.failWrites = true;
      assert.equal((await b.api.syncCloudNow()).phase, 'error'); const pending = (await valueOf(b, SYNC)).metadata.pending; assert(pending);
      const failed = cloud.attempts.at(-1); cloud.failWrites = false;
      await b.api.lockCloudSync(); await b.sessionStore.clear(); await b.api.unlockCloudSync(undefined, password); await saved(b); await saved(a);
      assert.equal((await valueOf(a, 'covelet.drive-retry.v1')).body, 'retry data must survive'); assert.equal((await valueOf(b, SYNC)).metadata.pending, null);
      assert(cloud.attempts.some((attempt, index) => index > cloud.attempts.indexOf(failed) && attempt.name === failed.name && Buffer.from(attempt.bytes).equals(Buffer.from(failed.bytes))), 'retry must send exactly the staged filename and ciphertext');
      const writes = cloud.attempts.length; await saved(a); await saved(b); assert.equal(cloud.attempts.length, writes, 'unchanged repeated sync writes no bytes');
    } finally { await a.close(); await b.close(); }
  });
}

test('OneDrive missing CDN permission reaches public controller status and exact-origin grant safely resumes', async () => {
  const cloud = service('onedrive'), a = device(cloud, 'a'), b = device(cloud, 'b', { cdnGranted: false });
  try {
    await a.localData.set({ [key]: { body: 'remote data' } }); await b.localData.set({ 'covelet.local-draft.v1': { body: 'local draft' } });
    await configure(a, cloud); await saved(a); await configure(b, cloud);
    const before = cloud.objects().map((item) => sha(item.bytes)).sort(), writes = cloud.attempts.length;
    const denied = await b.api.syncCloudNow();
    assert.equal(denied.phase, 'error'); assert.equal(denied.code, 'CLOUD_DOWNLOAD_PERMISSION'); assert.equal(denied.downloadOrigin, 'https://download.files.1drv.com');
    assert.equal(b.api.getCloudSyncStatus().downloadOrigin, denied.downloadOrigin); assert.equal(cloud.attempts.length, writes);
    assert.deepEqual(cloud.objects().map((item) => sha(item.bytes)).sort(), before); assert.equal((await valueOf(b, 'covelet.local-draft.v1')).body, 'local draft');
    b.grants.add(denied.downloadOrigin); await saved(b); await saved(a);
    assert.equal((await valueOf(b, key)).body, 'remote data'); assert.equal((await valueOf(a, 'covelet.local-draft.v1')).body, 'local draft');
  } finally { await a.close(); await b.close(); }
});

test('Google Drive identical duplicate media dedupe while wrong passwords and corrupt same-name objects preserve local/remote data', async () => {
  const cloud = service('gdrive'), a = device(cloud, 'a'), b = device(cloud, 'b'), wrong = device(cloud, 'c');
  try {
    await a.localData.set({ [key]: { body: 'remote secret' } }); await configure(a, cloud); await saved(a);
    const namespace = sha(encoder.encode('covelet/all-data-v1'));
    const index = cloud.objects().find((file) => file.appProperties.coveletNamespace === namespace);
    assert(index); cloud.fixture.add('identical-copy', index.name, index.bytes, namespace);
    await configure(b, cloud); await saved(b); assert.equal((await valueOf(b, key)).body, 'remote secret');
    await wrong.localData.set({ [key]: { body: 'local wrong-password draft' } }); await configure(wrong, cloud, 'wrong synthetic drive password');
    const before = cloud.objects().map((item) => sha(item.bytes)).sort(), writes = cloud.attempts.length;
    assert.equal((await wrong.api.syncCloudNow()).code, 'CLOUD_DECRYPT'); assert.equal(cloud.attempts.length, writes);
    assert.equal((await valueOf(wrong, key)).body, 'local wrong-password draft'); assert.deepEqual(cloud.objects().map((item) => sha(item.bytes)).sort(), before);
    cloud.fixture.add('corrupt-copy', index.name, encoder.encode('corrupt same-name media'), namespace);
    const preserved = cloud.objects().map((item) => sha(item.bytes)).sort(); assert.equal((await b.api.syncCloudNow()).code, 'CLOUD_CONFLICT');
    assert.equal(cloud.attempts.length, writes); assert.deepEqual(cloud.objects().map((item) => sha(item.bytes)).sort(), preserved);
    assert.equal((await valueOf(b, key)).body, 'remote secret');
  } finally { await a.close(); await b.close(); await wrong.close(); }
});
