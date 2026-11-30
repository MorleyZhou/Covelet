import { tr, getLocale } from "../i18n/index.js";
import { localData, syncDataStore as defaultSnapshotStore } from './local-data.js';
import * as navigationStorage from './storage.js';
import { createEmptyState } from './model.js';
import { createReplica, validateReplica, combineReplicas, recordChanges, portableState, materializeState, syncConflicts } from './sync.js';
import { validateCloudConfig, createCloudProvider, cloudOrigin, parseCloudSnapshotName, isCloudProviderError } from './cloud-providers.js';
import * as packagedWasm from './sync-wasm.js';
import { encryptCloudPayload, decryptCloudPayload, validateCloudPassword, CLOUD_OBJECT_LIMIT, CLOUD_PLAINTEXT_LIMIT } from './cloud-crypto.js';
import { revisionDiff, applyRevisionSelection } from './revision-diff.js';
import { createToolSync, validateToolReplica, materializeToolReplicas } from './tool-sync.js';
import { isWebdavError } from './cloud-webdav.js';
import { probeCloudConnection } from './cloud-connection.js';
import { createFullDataSync } from './full-data-sync.js';
import { sameJson } from './json-equal.js';
import { resolvePasswordEpoch, createPasswordEpoch, epochPrefix } from './cloud-password-epoch.js';
import { isOAuthCloudProvider, isCloudOAuthError, refreshCloudDriveToken } from './cloud-oauth.js';

const LOCAL_KEY = 'covelet.cloud.local.v1';
const SESSION_KEY = 'covelet.cloud.session.v1';
const ROTATION_KEY = 'covelet.cloud.rotation.v1';
const FULL_KEY = 'covelet.data-sync.v1';
const ARCHIVE_KEY = 'covelet.data-sync.archived.v1';
const LOCK = 'covelet.cloud.sync.v1';
const MAX_OBJECTS = 2000;
const MAX_ACTORS = 100;
const MAX_TOTAL_BYTES = 4 * 1024 * 1024;
const MAX_CREDENTIAL_ENVELOPE = 64 * 1024;
const CREDENTIAL_FORMAT = 'covelet-local-cloud-credentials';
const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });
const clone = (value) => structuredClone(value);
const same = sameJson;
const failure = (message, code = 'CLOUD_INVALID') => Object.assign(new Error(message), { code });
const empty = () => ({ version: 1, profile: null, autoSync: false, metadata: null });
const messages = {
  get CLOUD_PASSWORD_CHANGED() { return tr('同步密码已更换，请使用新密码并在需要时重新填写存储访问凭据。'); },
  get CLOUD_ROTATION_REQUIRED() { return tr('请先完成同步并处理冲突，再修改同步密码。'); },
  get CLOUD_ROTATION_PENDING() { return tr('密码更换尚未完成，请使用新密码解锁以继续。'); },
  get CLOUD_EPOCH_UNSUPPORTED() { return tr('此存储服务不支持安全更换同步密码，本机和云端数据已保留。'); },
  get CLOUD_LOCKED() { return tr('同步连接已锁定，请先解锁。'); },
  get CLOUD_CREDENTIAL_UNLOCK() { return tr('无法解锁本机保存的访问凭据，请检查同步密码。'); },
  get CLOUD_CREDENTIALS_REQUIRED() { return tr('请填写访问凭据和同步密码。'); },
  get CLOUD_PERMISSION() { return tr("尚未授权访问这个云服务，请先在设置中授权。"); },
  get CLOUD_UNAVAILABLE() { return tr("请加载 Chrome 或 Edge 扩展，再授权使用云同步。"); },
  get CLOUD_DECRYPT() { return tr('无法解密云端数据。请确认使用了原来的同步密码。'); },
  get CLOUD_PASSWORD() { return tr("同步密码至少需要 12 个字符。"); },
  get CLOUD_CAPACITY() { return tr("云同步数据或历史超出限制，已保留全部本地数据；请使用 ZIP 备份。"); },
  get CLOUD_INTEGRITY() { return tr("云端同步数据校验失败，未用部分数据覆盖本机。"); },
  get CLOUD_INVALID() { return tr("同步配置或数据无效，本机数据已保留。"); },
  get CLOUD_LOCAL() { return tr("无法保存本机云同步状态，未上传新版本。"); },
  get CLOUD_INVALID_CONFIG() { return tr("云存储配置无效，请检查填写内容。"); },
  get CLOUD_CREDENTIALS() { return tr("请输入有效的云存储访问凭据。"); },
  get CLOUD_AUTH() { return tr("云存储身份验证失败，请检查凭据和访问权限。"); },
  get CLOUD_NOT_FOUND() { return tr("云端仓库、分支或存储目录不可访问，请检查配置和权限。"); },
  get CLOUD_RATE_LIMIT() { return tr("云服务请求过于频繁，请稍后重试。"); },
  get CLOUD_INVALID_RESPONSE() { return tr("云服务返回了无效的数据，本地数据未被覆盖。"); },
  get CLOUD_LIMIT() { return tr("云端快照数量或大小超出限制，请使用单独的存储目录。"); },
  get CLOUD_CONFLICT() { return tr("云端存在同名但内容不同的快照，已停止写入并保留本地数据。"); },
  get CLOUD_REQUEST_FAILED() { return tr("云服务请求未成功，请检查配置和网络后重试。"); },
  get CLOUD_PENDING() { return tr("请先完成待上传版本的同步，再恢复历史项目。"); },
  get CLOUD_HISTORY_STALE() { return tr("版本预览已失效，或本机导航已更新，请重新查看差异。"); },
  get CLOUD_HISTORY_SELECTION() { return tr("所选项目不能恢复，请重新查看差异并选择关联的文件夹。"); },
  get CLOUD_TARGET_PENDING() { return tr("还有尚未上传的同步版本，请先完成当前云端同步，再切换存储位置。"); },
  get CLOUD_TARGET_CONFLICTS() { return tr("当前云端还有冲突版本，请先选择保留的版本并完成同步，再切换存储位置。"); },
  get TOOLS_SYNC_TARGET() { return tr('工具内容还有待上传或冲突版本，请先处理后再切换存储位置。'); },
  get REVISION_CONFLICT() { return tr("数据已在另一个标签页更新，本次未覆盖；请重新同步。"); },
  get SYNC_DEVICE_CONFLICT() { return tr("同一设备出现不一致的同步版本，已保留本地数据。"); },
  get SYNC_CAPACITY() { return tr("同步历史超出限制，已保留本地数据；请使用 ZIP 备份。"); },
};

function providerSecrets(profile, input) {
  const keys = profile.provider === 'webdav' ? ['username', 'appPassword']
    : isOAuthCloudProvider(profile.provider) ? ['token', 'refreshToken', 'expiresAt', 'authMode']
      : ['github', 'gitlab'].includes(profile.provider) ? ['token'] : ['accessKeyId', 'secretAccessKey', 'sessionToken'];
  return Object.fromEntries(keys.filter(key => typeof input?.[key] === 'string').map(key => [key, input[key]]));
}

function publicError(cause) {
  if (isWebdavError(cause) || isCloudProviderError(cause) || isCloudOAuthError(cause)) return cause;
  const mapped = { DATA_SYNC_INVALID: 'CLOUD_INTEGRITY', DATA_SYNC_CAPACITY: 'CLOUD_CAPACITY', DATA_SYNC_TARGET: 'CLOUD_ROTATION_REQUIRED',
    DATA_SYNC_LOCAL: 'CLOUD_LOCAL', DATA_SYNC_CONFLICT_STALE: 'CLOUD_HISTORY_STALE' }[cause?.code];
  const code = Object.hasOwn(messages, cause?.code) ? cause.code : mapped || 'CLOUD_REQUEST';
  return failure(messages[code] || tr("云服务请求失败，请检查授权、凭据、网络及服务权限；本地数据仍然保留。"), code);
}

export function supportsCloudSync() {
  const chrome = globalThis.chrome;
  return Boolean(chrome?.runtime?.id && chrome.permissions?.contains && chrome.storage?.local && chrome.storage?.session);
}

function chromeCall(area, method, argument) {
  return new Promise((resolve, reject) => {
    try {
      area[method](argument, (result) => {
        if (globalThis.chrome?.runtime?.lastError) reject(failure(tr("云同步状态存储失败。"), 'CLOUD_LOCAL'));
        else resolve(result);
      });
    } catch { reject(failure(tr("云同步状态存储失败。"), 'CLOUD_LOCAL')); }
  });
}

function localConfigStore() {
  return {
    async read() {
      try { return (await localData.get(LOCAL_KEY))[LOCAL_KEY] || null; }
      catch { throw failure(tr("无法读取本机云同步设置。"), 'CLOUD_LOCAL'); }
    },
    async write(value) {
      try { await localData.set({ [LOCAL_KEY]: value }); }
      catch { throw failure(tr("无法保存本机云同步设置。"), 'CLOUD_LOCAL'); }
    },
  };
}

// storage.session is shared across extension tabs and is not persisted across a
// browser restart. A plain web preview uses memory, never sessionStorage.
function sessionCredentialsStore() {
  let memory = null;
  return {
    async read() {
      if (globalThis.chrome?.runtime?.id && globalThis.chrome.storage?.session) return (await chromeCall(globalThis.chrome.storage.session, 'get', SESSION_KEY))[SESSION_KEY] || null;
      return clone(memory);
    },
    async write(value) {
      if (globalThis.chrome?.runtime?.id && globalThis.chrome.storage?.session) return chromeCall(globalThis.chrome.storage.session, 'set', { [SESSION_KEY]: value });
      memory = clone(value);
    },
    async clear() {
      if (globalThis.chrome?.runtime?.id && globalThis.chrome.storage?.session) return chromeCall(globalThis.chrome.storage.session, 'remove', SESSION_KEY);
      memory = null;
    },
  };
}

async function defaultPermission(origin) {
  if (!supportsCloudSync()) throw failure(messages.CLOUD_UNAVAILABLE, 'CLOUD_UNAVAILABLE');
  return new Promise((resolve) => {
    try { globalThis.chrome.permissions.contains({ origins: [`${origin}/*`] }, (allowed) => resolve(!globalThis.chrome.runtime.lastError && allowed)); }
    catch { resolve(false); }
  });
}

function newActor(uuid) {
  const actor = uuid().replaceAll('-', '').toLowerCase();
  if (!/^[a-f0-9]{32}$/.test(actor)) throw failure(tr("同步设备标识无效。"));
  return actor;
}

export function createCloudSync({ stateStore = navigationStorage, configStore = localConfigStore(), sessionStore = sessionCredentialsStore(),
  providerFactory: rawProviderFactory = createCloudProvider, validateConfig = validateCloudConfig, originOf = cloudOrigin, parseName = parseCloudSnapshotName,
  signer = packagedWasm, hasPermission = defaultPermission, locks = globalThis.navigator?.locks,
  refreshToken = refreshCloudDriveToken,
  uuid = () => globalThis.crypto.randomUUID(), crypto = globalThis.crypto, now = () => Date.now(),
  autoDelay = 15_000, pullInterval = 60_000, eventWindow = globalThis.window, eventDocument = globalThis.document,
  toolSyncStore, toolsStore, fullData = true, snapshotStore = defaultSnapshotStore, fullSyncStore, fullHistoryStore, fullPendingStore, legacySeed = true } = {}) {
  let serial = Promise.resolve();
  let flight;
  let started = false;
  let timer;
  let interval;
  let unsubscribe;
  let lastPull = 0;
  let applying = false;
  let lastObserved;
  let historyPreview;
  let lastConnectionTest;
  let lockGeneration = 0;
  let exclusiveActive = 0;
  const listeners = new Set();
  let status = { phase: 'unconfigured', message: tr("尚未配置自定义云同步。"), lastSync: 0, conflicts: 0, autoSync: false, unlocked: false, localChanges: false };
  const report = (patch) => {
    status = { ...status, ...patch };
    for (const listener of listeners) { try { listener(clone(status)); } catch { /* Consumer errors cannot break synchronization. */ } }
    return clone(status);
  };
  const guarded = async action => { exclusiveActive++; try { return await action(); } finally { exclusiveActive--; } };
  const exclusive = (action) => {
    if (locks?.request) return locks.request(LOCK, { mode: 'exclusive' }, () => guarded(action));
    if (supportsCloudSync()) return Promise.reject(failure(tr("无法开始同步，请稍后重试。"), 'CLOUD_LOCAL'));
    const result = serial.then(() => guarded(action), () => guarded(action));
    serial = result.catch(() => {});
    return result;
  };
  // Full-data owns its own lock before calling access(). Never wait for the
  // cloud-config lock there: a simultaneous save can already be waiting for
  // full-data. A busy refresh yields safely and lets that save complete.
  const refreshExclusive = action => locks?.request
    ? locks.request(LOCK, { mode: 'exclusive', ifAvailable: true }, lock => {
      if (lock === null) throw failure(messages.CLOUD_LOCAL, 'CLOUD_LOCAL');
      return guarded(action);
    })
    : exclusiveActive ? Promise.reject(failure(messages.CLOUD_LOCAL, 'CLOUD_LOCAL')) : exclusive(action);
  const providerFactory = (profile, secrets, options = {}) => rawProviderFactory(profile, secrets, {
    ...options, hasPermission,
    beforeRequest: async origin => {
      await options.beforeRequest?.(origin);
      if (origin && !await hasPermission(origin)) throw failure(messages.CLOUD_PERMISSION, 'CLOUD_PERMISSION');
    },
    ...(isOAuthCloudProvider(profile.provider) && { getAccessToken: async () => {
      await options.beforeRequest?.();
      if (secrets?.expiresAt && Number(secrets.expiresAt) <= now()) throw failure(messages.CLOUD_AUTH, 'CLOUD_AUTH');
      return secrets?.token;
    } }),
  });
  const hash = async (value) => {
    const bytes = encoder.encode(JSON.stringify(value));
    if (bytes.length > 1024 * 1024) throw failure(messages.CLOUD_CAPACITY, 'CLOUD_CAPACITY');
    return signer.sha256(bytes);
  };
  const boundedDocuments = (documents) => {
    if (Object.keys(documents).length > MAX_ACTORS || encoder.encode(JSON.stringify(documents)).length > MAX_TOTAL_BYTES) throw failure(messages.CLOUD_CAPACITY, 'CLOUD_CAPACITY');
    return documents;
  };
  const read = async () => {
    const value = await configStore.read();
    if (!value) return empty();
    if (value.version !== 1 || typeof value.autoSync !== 'boolean'
      || Object.keys(value).some(key => !['version', 'profile', 'autoSync', 'metadata', 'credentialEnvelope', 'passwordEpoch'].includes(key))) throw failure(tr("云同步本机设置无效。"));
    if (value.passwordEpoch !== undefined && !/^[a-f0-9]{32}$/.test(value.passwordEpoch)) throw failure(messages.CLOUD_INVALID, 'CLOUD_INVALID');
    const profile = value.profile === null ? null : validateConfig(value.profile);
    const { credentialEnvelope } = value;
    if (credentialEnvelope !== undefined && (!profile || typeof credentialEnvelope !== 'string'
      || !credentialEnvelope.length || credentialEnvelope.length > MAX_CREDENTIAL_ENVELOPE)) throw failure(messages.CLOUD_CREDENTIAL_UNLOCK, 'CLOUD_CREDENTIAL_UNLOCK');
    let metadata = value.metadata;
    if (metadata) {
      if (!profile || metadata.version !== 1 || typeof metadata.target !== 'string' || !/^[a-f0-9]{64}$/.test(metadata.target)
        || !Number.isSafeInteger(metadata.publishedClock) || metadata.publishedClock < 0 || !Number.isFinite(metadata.lastSync) || metadata.lastSync < 0
        || Object.keys(metadata).some((key) => !['version', 'target', 'document', 'documents', 'base', 'pending', 'publishedClock', 'lastSync'].includes(key))) throw failure(tr("本机云同步文档无效。"));
      const document = validateReplica(metadata.document);
      if (!/^[a-f0-9]{32}$/.test(document.actor) || document.clock < 1 || metadata.publishedClock > document.clock) throw failure(tr("本机云同步设备版本无效。"));
      const documents = boundedDocuments(combineReplicas(metadata.documents, { [document.actor]: document }));
      if (metadata.pending && (typeof metadata.pending.body !== 'string' || encoder.encode(metadata.pending.body).length > CLOUD_OBJECT_LIMIT
        || !parseName(metadata.pending.name) || parseName(metadata.pending.name).actor !== document.actor || parseName(metadata.pending.name).clock !== document.clock
        || Object.keys(metadata.pending).some((key) => !['name', 'body'].includes(key)))) throw failure(tr("本机待上传版本无效。"));
      metadata = { ...clone(metadata), document, documents, base: portableState(metadata.base) };
    }
    return { version: 1, profile, autoSync: value.autoSync, metadata, ...(credentialEnvelope === undefined ? {} : { credentialEnvelope }),
      ...(value.passwordEpoch && { passwordEpoch: value.passwordEpoch }) };
  };
  const persist = async (config) => {
    try { await configStore.write(clone(config)); } catch { throw failure(tr("无法保存本机云同步状态。"), 'CLOUD_LOCAL'); }
  };
  const targetOf = (profile) => hash(profile);
  // The device-only config stores an authenticated envelope, never the sync
  // password or an unwrapped provider credential. Its contents identify the
  // intended provider target, so copying an envelope to another profile fails.
  const sealCredentials = async (target, credentials, password) => {
    const plaintext = encoder.encode(JSON.stringify({ format: CREDENTIAL_FORMAT, target, credentials }));
    try { return decoder.decode(await encryptCloudPayload(plaintext, password, { crypto })); }
    finally { plaintext.fill(0); }
  };
  const openCredentials = async (config, target, password) => {
    let plaintext;
    try {
      plaintext = await decryptCloudPayload(encoder.encode(config.credentialEnvelope), password, { crypto });
      const data = JSON.parse(decoder.decode(plaintext));
      if (data?.format !== CREDENTIAL_FORMAT || data.target !== target || !data.credentials || typeof data.credentials !== 'object') throw Error();
      const credentials = providerSecrets(config.profile, data.credentials);
      if (!same(credentials, data.credentials)) throw Error();
      providerFactory(config.profile, credentials, { signer });
      return credentials;
    } catch {
      throw failure(messages.CLOUD_CREDENTIAL_UNLOCK, 'CLOUD_CREDENTIAL_UNLOCK');
    } finally { plaintext?.fill(0); }
  };
  const currentSession = async (target) => {
    const value = await sessionStore.read();
    if (!value || value.target !== target || typeof value.password !== 'string' || !value.secrets || typeof value.secrets !== 'object') return null;
    validateCloudPassword(value.password);
    return value;
  };
  const rememberSuccessfulSession = async (config, session) => {
    if (config.credentialEnvelope || !config.profile || await targetOf(config.profile) !== session.target
      || !same(await currentSession(session.target), session)) return;
    const credentials = providerSecrets(config.profile, session.secrets);
    const credentialEnvelope = await sealCredentials(session.target, credentials, session.password);
    if (same(await currentSession(session.target), session)) await persist({ ...config, credentialEnvelope });
  };
  const checkLockGeneration = (generation) => {
    if (generation !== lockGeneration) throw failure(messages.CLOUD_LOCKED, 'CLOUD_LOCKED');
  };
  const writeSession = async (value, generation) => {
    checkLockGeneration(generation);
    await sessionStore.write(value);
    if (generation !== lockGeneration) {
      // Callers still hold the shared exclusive lock, so a later save/unlock
      // cannot publish a newer session before this cancelled write is cleared.
      await sessionStore.clear();
      checkLockGeneration(generation);
    }
  };
  const needsTokenRefresh = (profile, credentials) => isOAuthCloudProvider(profile?.provider)
    && ['pkce', 'chrome-identity'].includes(credentials?.authMode)
    && (!Number.isSafeInteger(Number(credentials.expiresAt)) || Number(credentials.expiresAt) <= now() + 60_000);
  const refreshedCredentials = async (profile, credentials, check) => {
    const next = providerSecrets(profile, await refreshToken(profile, credentials, { hasPermission, beforeRequest: check, crypto, now }));
    providerFactory(profile, next, { signer }); // Validate without I/O.
    if (needsTokenRefresh(profile, next)) throw failure(messages.CLOUD_AUTH, 'CLOUD_AUTH');
    return next;
  };
  const readConnection = async () => {
    const config = await read();
    if (!config.profile) throw failure(messages.CLOUD_LOCKED, 'CLOUD_LOCKED');
    const session = await currentSession(await targetOf(config.profile));
    if (!session) throw failure(messages.CLOUD_LOCKED, 'CLOUD_LOCKED');
    return { config, session };
  };
  const activeConnection = async ({ withinLock = false } = {}) => {
    const initial = await readConnection();
    if (!needsTokenRefresh(initial.config.profile, initial.session.secrets)) return initial;
    const action = async () => {
      const generation = lockGeneration;
      let { config, session } = await readConnection();
      if (!needsTokenRefresh(config.profile, session.secrets)) return { config, session };
      const check = async origin => {
        checkLockGeneration(generation); await checkAccess(config, session);
        if (origin && !await hasPermission(origin)) throw failure(messages.CLOUD_PERMISSION, 'CLOUD_PERMISSION');
        checkLockGeneration(generation);
      };
      const credentials = await refreshedCredentials(config.profile, session.secrets, check);
      await check();
      const credentialEnvelope = await sealCredentials(session.target, credentials, session.password);
      await check();
      // Read the owning config again rather than replacing metadata from the
      // operation that originally requested a token.
      config = { ...await read(), credentialEnvelope };
      await check(); await persist(config); await check();
      session = { ...session, secrets: credentials, connectionTest: null,
        credentialFingerprint: session.credentialFingerprint || await hash({ profile: config.profile, secrets: session.secrets }) };
      await writeSession(session, generation);
      return { config, session };
    };
    return withinLock ? action() : refreshExclusive(action);
  };
  const refreshUnlockedCredentials = async (config, credentials, password, generation) => {
    if (!needsTokenRefresh(config.profile, credentials)) return credentials;
    const target = await targetOf(config.profile), originalEnvelope = config.credentialEnvelope;
    const check = async origin => {
      checkLockGeneration(generation);
      const latest = await read();
      if (await targetOf(latest.profile) !== target || latest.credentialEnvelope !== originalEnvelope) throw failure(messages.CLOUD_LOCKED, 'CLOUD_LOCKED');
      if (origin && !await hasPermission(origin)) throw failure(messages.CLOUD_PERMISSION, 'CLOUD_PERMISSION');
      checkLockGeneration(generation);
    };
    const next = await refreshedCredentials(config.profile, credentials, check);
    await check(); const credentialEnvelope = await sealCredentials(target, next, password); await check();
    Object.assign(config, await read(), { credentialEnvelope });
    await persist(config); checkLockGeneration(generation);
    return next;
  };
  const metadataFor = async (config) => {
    const target = await targetOf(config.profile);
    if (config.metadata?.target === target) return config.metadata;
    const document = { ...createReplica(newActor(uuid)), clock: 1 };
    return { version: 1, target, document, documents: { [document.actor]: document }, base: portableState(createEmptyState()),
      pending: null, publishedClock: 0, lastSync: 0 };
  };
  const inspectSettings = async ({ clearError = false } = {}) => {
    const config = await read();
    const target = config.profile ? await targetOf(config.profile) : null;
    const session = target ? await currentSession(target) : null;
    if (fullData) await fullSync.loadFullDataSyncSettings();
    const fullStatus = fullData ? fullSync.getFullDataSyncStatus() : null;
    const conflicts = fullData ? fullStatus.conflicts : config.metadata ? syncConflicts(config.metadata.documents).length : 0;
    const preserveError = !clearError && Boolean(session) && status.phase === 'error';
    const phase = session ? (['syncing', 'saved'].includes(status.phase) || preserveError ? status.phase : conflicts > 0 ? 'conflict' : 'idle') : config.profile ? 'locked' : 'unconfigured';
    const message = preserveError ? status.message : phase === 'conflict' ? tr('有冲突待处理') : session ? tr('同步连接已解锁。') : config.profile ? messages.CLOUD_LOCKED : tr("尚未配置自定义云同步。");
    report({ phase, message, code: preserveError ? status.code : null,
      autoSync: config.autoSync, unlocked: Boolean(session), lastSync: fullData ? fullStatus.lastSync : config.metadata?.lastSync || 0, conflicts,
      ...(fullData ? { pending: fullStatus.pending } : {}) });
    return { profile: clone(config.profile), autoSync: config.autoSync, configured: Boolean(config.profile), unlocked: Boolean(session),
      credentialsStored: Boolean(config.credentialEnvelope), connectionTest: clone(session?.connectionTest || null) };
  };
  const schedule = () => {
    clearTimeout(timer);
    if (!started) return;
    timer = setTimeout(async () => {
      try { const settings = await api.loadCloudSyncSettings(); if (settings.autoSync && settings.unlocked) await api.syncCloudNow(); } catch { /* Status holds the safe failure. */ }
    }, autoDelay);
    timer.unref?.();
  };
  const checkAccess = async (config, session) => {
    if (!same(await currentSession(session.target), session)) throw failure(messages.CLOUD_LOCKED, 'CLOUD_LOCKED');
    const latest = await read();
    if (!latest.profile || await targetOf(latest.profile) !== session.target || await targetOf(config.profile) !== session.target) throw failure(messages.CLOUD_LOCKED, 'CLOUD_LOCKED');
    if (!await hasPermission(originOf(config.profile))) throw failure(messages.CLOUD_PERMISSION, 'CLOUD_PERMISSION');
  };
  const toolSync = createToolSync({ store: toolSyncStore, tools: toolsStore, locks, crypto, uuid, now, autoDelay, pullInterval, eventWindow, eventDocument,
    access: async () => {
      const { config, session } = await activeConnection();
      const target = session.target;
      await checkAccess(config, session);
      // Navigation readers only understand navigation snapshots. A separate
      // directory also prevents tool-body traffic from entering that history.
      const profile = validateConfig({ ...config.profile, prefix: `${config.profile.prefix}/tools-v1` });
      const check = () => checkAccess(config, session);
      return { target, password: session.password, autoSync: config.autoSync, check,
        provider: providerFactory(profile, session.secrets, { signer, beforeRequest: check }) };
    } });
  const fullAccess = async ({ readOnly = false, expectedTarget } = {}) => {
    const generation = lockGeneration;
    let { config, session } = await activeConnection();
    const target = session.target;
    if (expectedTarget && expectedTarget !== target) throw failure(messages.CLOUD_LOCKED, 'CLOUD_LOCKED');
    if (!session) throw failure(messages.CLOUD_LOCKED, 'CLOUD_LOCKED');
    const check = async () => {
      checkLockGeneration(generation);
      await checkAccess(config, session);
      checkLockGeneration(generation);
    };
    await check();
    if (await snapshotStore.readPasswordRotation?.()) throw failure(messages.CLOUD_ROTATION_PENDING, 'CLOUD_ROTATION_PENDING');
    const at = (base, suffix) => providerFactory(validateConfig({ ...config.profile, prefix: `${base}/${suffix}` }), session.secrets, { signer, beforeRequest: check });
    let route;
    try { route = await resolvePasswordEpoch({ root: config.profile.prefix, providerAt: base => at(base, 'all-data-v1'), target, password: session.password, crypto }); }
    catch (cause) { if (cause?.code === 'CLOUD_PASSWORD_CHANGED') await invalidatePasswordSession(); throw cause; }
    if ((config.passwordEpoch || null) !== route.epoch) {
      const prior = await (fullSyncStore || snapshotStore.syncMetadataStore)?.read();
      if (config.passwordEpoch || prior?.metadata?.target === target) {
        await invalidatePasswordSession(); throw failure(messages.CLOUD_PASSWORD_CHANGED, 'CLOUD_PASSWORD_CHANGED');
      }
      // First connection to an already-rotated directory: the supplied password
      // has authenticated its active proof, and there is no old branch to rebase.
      config = { ...config, passwordEpoch: route.epoch };
      await persist(config);
    }
    if (!readOnly && !route.epoch) {
      await flushLegacyPending(config, session);
      config = await read();
    }
    const providerAt = suffix => at(route.prefix, suffix);
    // Legacy sessions have no local password verifier. Remember their secrets
    // only after successful sync, with the same session and target still active.
    const afterSync = readOnly || config.credentialEnvelope ? undefined : () => exclusive(async () => {
      await rememberSuccessfulSession(await read(), session);
    }).catch(() => { /* A failed local migration does not invalidate a completed sync. */ });
    const provider = providerAt('all-data-v1');
    const githubV2 = provider.githubStorage ? { provider: providerAt('all-data-v2'), assetProvider: providerAt('all-data-v2/blobs') } : null;
    return { target, password: session.password, autoSync: config.autoSync, check,
      provider, assetProvider: providerAt('all-data-v1/blobs'), githubV2, afterSync, passwordEpoch: route.epoch };
  };
  // The first upgraded device imports the old formats without asking old
  // clients to understand the new protocol. Once an all-data manifest exists,
  // the unified directory is authoritative and legacy clients must be upgraded.
  const seedLegacyData = async (snapshot) => {
    const { config, session } = await activeConnection();
    const records = clone(snapshot.records);
    const replace = (key, value) => {
      const index = records.findIndex((item) => item.namespace === 'preferences' && item.key === key);
      const next = { namespace: 'preferences', key, value };
      if (index < 0) records.push(next); else records[index] = next;
    };
    const navigation = records.find((item) => item.namespace === 'preferences' && item.key === 'owntab.local.v1');
    const local = navigation?.value.state || await stateStore.loadState();
    const provider = providerFactory(config.profile, session.secrets, { signer, beforeRequest: () => checkAccess(config, session) });
    const incoming = await fetchDocuments(provider, config, session);
    if (Object.keys(incoming.documents).length) {
      const metadata = config.metadata || await metadataFor(config);
      const authored = recordChanges(metadata.document, metadata.base, local, metadata.documents);
      const merged = materializeState(combineReplicas(metadata.documents, incoming.documents, { [authored.actor]: authored }), local);
      replace('owntab.local.v1', { ...(navigation?.value || { version: 1, snapshots: [] }), state: merged });
    }
    const toolConfig = toolSyncStore ? await toolSyncStore.read() : (await localData.get('covelet.tools.cloud.v1'))['covelet.tools.cloud.v1'];
    const toolProvider = providerFactory(validateConfig({ ...config.profile, prefix: `${config.profile.prefix}/tools-v1` }), session.secrets, { signer, beforeRequest: () => checkAccess(config, session) });
    let listing;
    try { listing = await toolProvider.list(); } catch (cause) { if (cause.code === 'CLOUD_NOT_FOUND') listing = []; else throw cause; }
    if (!Array.isArray(listing) || listing.length > MAX_OBJECTS) throw failure(messages.CLOUD_CAPACITY, 'CLOUD_CAPACITY');
    const latest = new Map(), documents = {}, seen = new Set();
    for (const item of listing) {
      const identity = parseName(item?.name);
      if (!identity || seen.has(item.name)) throw failure(messages.CLOUD_INTEGRITY, 'CLOUD_INTEGRITY');
      seen.add(item.name);
      const prior = latest.get(identity.actor);
      if (!prior || identity.clock > prior.clock) latest.set(identity.actor, { ...identity, name: item.name });
      else if (identity.clock === prior.clock && identity.digest !== prior.digest) throw failure(messages.CLOUD_INTEGRITY, 'CLOUD_INTEGRITY');
    }
    if (latest.size > MAX_ACTORS) throw failure(messages.CLOUD_CAPACITY, 'CLOUD_CAPACITY');
    let total = 0;
    for (const identity of latest.values()) {
      await checkAccess(config, session);
      const bytes = await toolProvider.read(identity.name); total += bytes?.byteLength || 0;
      if (!(bytes instanceof Uint8Array) || bytes.length > CLOUD_OBJECT_LIMIT || total > MAX_TOTAL_BYTES || await signer.sha256(bytes) !== identity.digest) throw failure(messages.CLOUD_INTEGRITY, 'CLOUD_INTEGRITY');
      const payload = JSON.parse(decoder.decode(await decryptCloudPayload(bytes, session.password, { crypto })));
      if (payload?.format !== 'covelet-tools-sync' || payload.version !== 1 || Object.keys(payload).some((key) => !['format', 'version', 'document'].includes(key))) throw failure(messages.CLOUD_INTEGRITY, 'CLOUD_INTEGRITY');
      const document = validateToolReplica(payload.document);
      if (document.actor !== identity.actor || document.clock !== identity.clock) throw failure(messages.CLOUD_INTEGRITY, 'CLOUD_INTEGRITY');
      documents[document.actor] = document;
    }
    if (Object.keys(documents).length) {
      const old = records.find((item) => item.namespace === 'preferences' && item.key === 'covelet.tools.v1');
      const localTools = old?.value || { version: 3, revision: 0, notes: [], reading: [], snapshots: [], trash: [] };
      const combined = { ...documents };
      for (const document of Object.values(toolConfig?.metadata?.documents || {})) {
        const checked = validateToolReplica(document), prior = combined[checked.actor];
        if (!prior || checked.clock > prior.clock) combined[checked.actor] = checked;
        else if (checked.clock === prior.clock && !same(checked, prior)) throw failure(messages.CLOUD_INTEGRITY, 'CLOUD_INTEGRITY');
      }
      const merged = materializeToolReplicas(combined).data;
      const base = toolConfig?.metadata?.base || { notes: [], reading: [] };
      // Keep unsynced local edits and local-only tool collections. A competing
      // legacy version stays in its original immutable history for recovery.
      const mergeKind = (kind) => {
        const result = new Map(merged[kind].map((item) => [item.id, item]));
        const before = new Map(base[kind].map((item) => [item.id, item]));
        const current = new Map(localTools[kind].map((item) => [item.id, item]));
        for (const [id, item] of current) if (!same({ ...item, revision: 1 }, before.get(id))) result.set(id, item);
        for (const id of before.keys()) if (!current.has(id)) result.delete(id);
        return [...result.values()];
      };
      replace('covelet.tools.v1', { ...localTools, notes: mergeKind('notes'), reading: mergeKind('reading') });
    }
    return { version: 1, records };
  };
  const fullTarget = async () => { const config = await read(); return config.profile ? targetOf(config.profile) : null; };
  const fullSync = fullData ? createFullDataSync({ access: fullAccess, currentTarget: fullTarget, store: fullSyncStore, historyStore: fullHistoryStore, pendingStore: fullPendingStore, snapshotStore,
    signer, crypto, locks, uuid, now, autoDelay, pullInterval, eventWindow, eventDocument, seed: legacySeed ? seedLegacyData : undefined }) : null;
  if (fullSync) fullSync.subscribeFullDataSyncStatus((value) => {
    if (['syncing', 'saved', 'error', 'locked', 'conflict'].includes(value.phase)) report({ ...value, unlocked: value.phase === 'locked' ? false : status.unlocked });
  });
  async function flushLegacyPending(config, session) {
    if (config.metadata?.pending) {
      const provider = providerFactory(config.profile, session.secrets, { signer, beforeRequest: () => checkAccess(config, session) });
      await publishPending(config, session, provider);
    }
    const tools = toolSyncStore ? await toolSyncStore.read() : (await localData.get('covelet.tools.cloud.v1'))['covelet.tools.cloud.v1'];
    const pending = tools?.metadata?.pending;
    if (!pending) return;
    const identity = parseName(pending.name), bytes = encoder.encode(pending.body);
    if (!identity || bytes.length > CLOUD_OBJECT_LIMIT || await signer.sha256(bytes) !== identity.digest) throw failure(messages.CLOUD_INTEGRITY, 'CLOUD_INTEGRITY');
    const payload = JSON.parse(decoder.decode(await decryptCloudPayload(bytes, session.password, { crypto })));
    const document = validateToolReplica(payload.document);
    if (payload.format !== 'covelet-tools-sync' || payload.version !== 1 || Object.keys(payload).some((key) => !['format', 'version', 'document'].includes(key))
      || document.actor !== identity.actor || document.clock !== identity.clock || !same(document, tools.metadata.document)) throw failure(messages.CLOUD_INTEGRITY, 'CLOUD_INTEGRITY');
    const provider = providerFactory(validateConfig({ ...config.profile, prefix: `${config.profile.prefix}/tools-v1` }), session.secrets, { signer, beforeRequest: () => checkAccess(config, session) });
    await checkAccess(config, session); await provider.write(pending.name, bytes); await checkAccess(config, session);
    tools.metadata.publishedClock = document.clock; tools.metadata.pending = null;
    if (toolSyncStore) await toolSyncStore.write(tools); else await localData.set({ 'covelet.tools.cloud.v1': tools });
  }
  const parseRevision = async (name, body, password) => {
    const identity = parseName(name);
    if (!identity || !(body instanceof Uint8Array) || !body.length || body.length > CLOUD_OBJECT_LIMIT) throw failure(messages.CLOUD_INTEGRITY, 'CLOUD_INTEGRITY');
    if (await signer.sha256(body) !== identity.digest) throw failure(messages.CLOUD_INTEGRITY, 'CLOUD_INTEGRITY');
    const plaintext = await decryptCloudPayload(body, password, { crypto });
    let document, snapshot = null, createdAt = null;
    try {
      const payload = JSON.parse(decoder.decode(plaintext));
      if (payload?.format === 'covelet-sync-revision') {
        if (payload.version !== 1 || Object.keys(payload).some((key) => !['format', 'version', 'createdAt', 'document', 'state'].includes(key))
          || !Number.isSafeInteger(payload.createdAt) || payload.createdAt < 0 || payload.createdAt > 8640000000000000) throw Error('Invalid revision');
        document = validateReplica(payload.document); snapshot = portableState(payload.state); createdAt = payload.createdAt;
      } else document = validateReplica(payload);
    } catch { throw failure(messages.CLOUD_INTEGRITY, 'CLOUD_INTEGRITY'); }
    if (document.actor !== identity.actor || document.clock !== identity.clock) throw failure(messages.CLOUD_INTEGRITY, 'CLOUD_INTEGRITY');
    try { materializeState({ [document.actor]: document }); } catch { throw failure(messages.CLOUD_INTEGRITY, 'CLOUD_INTEGRITY'); }
    return { document, snapshot, createdAt };
  };
  const parseDocument = async (name, body, password) => (await parseRevision(name, body, password)).document;
  const historyAccess = async () => {
    const { config, session } = await activeConnection({ withinLock: true });
    if (!config.metadata) throw failure(messages.CLOUD_LOCKED, 'CLOUD_LOCKED');
    await checkAccess(config, session);
    const provider = providerFactory(config.profile, session.secrets, { signer, beforeRequest: () => checkAccess(config, session) });
    return { config, session, provider };
  };
  const fetchDocuments = async (provider, config, session) => {
    await checkAccess(config, session);
    const listing = await provider.list();
    if (!Array.isArray(listing) || listing.length > MAX_OBJECTS) throw failure(messages.CLOUD_CAPACITY, 'CLOUD_CAPACITY');
    const latest = new Map();
    for (const item of listing) {
      const identity = parseName(item?.name);
      if (!identity) throw failure(messages.CLOUD_INTEGRITY, 'CLOUD_INTEGRITY');
      if (item.size !== undefined && (!Number.isSafeInteger(item.size) || item.size < 1 || item.size > CLOUD_OBJECT_LIMIT)) throw failure(messages.CLOUD_CAPACITY, 'CLOUD_CAPACITY');
      const prior = latest.get(identity.actor);
      if (!prior || identity.clock > prior.clock) latest.set(identity.actor, { ...identity, name: item.name });
      else if (identity.clock === prior.clock && identity.digest !== prior.digest) throw failure(messages.CLOUD_INTEGRITY, 'CLOUD_INTEGRITY');
    }
    if (latest.size > MAX_ACTORS) throw failure(messages.CLOUD_CAPACITY, 'CLOUD_CAPACITY');
    const documents = {};
    let total = 0;
    for (const item of latest.values()) {
      await checkAccess(config, session);
      const bytes = await provider.read(item.name);
      total += bytes?.byteLength || 0;
      if (total > MAX_TOTAL_BYTES) throw failure(messages.CLOUD_CAPACITY, 'CLOUD_CAPACITY');
      documents[item.actor] = await parseDocument(item.name, bytes, session.password);
    }
    // Validate every selected document as a complete state before exposing any
    // received data to navigation storage. Corrupt/oversized batches fail whole.
    materializeState(documents);
    return { documents, names: new Set(listing.map((item) => item.name)) };
  };
  const publishPending = async (config, session, provider, remoteNames = new Set()) => {
    const pending = config.metadata.pending;
    if (!pending) return;
    const bytes = encoder.encode(pending.body);
    const pendingDocument = await parseDocument(pending.name, bytes, session.password);
    if (!same(pendingDocument, config.metadata.document)) throw failure(messages.CLOUD_INTEGRITY, 'CLOUD_INTEGRITY');
    if (!remoteNames.has(pending.name)) {
      await checkAccess(config, session);
      await provider.write(pending.name, bytes);
    }
    // A request already in flight cannot be recalled, but a response received
    // after locking must not acknowledge the pending revision or revive the UI.
    await checkAccess(config, session);
    config.metadata.publishedClock = pendingDocument.clock;
    config.metadata.pending = null;
    await persist(config);
  };
  const rotationConnection = async (config, credentials, password, epoch, generation, expectedSession) => {
    const target = await targetOf(config.profile);
    const check = async () => {
      checkLockGeneration(generation);
      const current = await read();
      if (!same(current.profile, config.profile) || !await hasPermission(originOf(config.profile))
        || !same(await currentSession(target), expectedSession)) throw failure(messages.CLOUD_LOCKED, 'CLOUD_LOCKED');
    };
    const prefix = epochPrefix(config.profile.prefix, epoch);
    const at = suffix => providerFactory(validateConfig({ ...config.profile, prefix: `${prefix}/${suffix}` }), credentials, { signer, beforeRequest: check });
    await check();
    return { target, password, passwordEpoch: epoch, provider: at('all-data-v1'), assetProvider: at('all-data-v1/blobs'), check };
  };
  const writeRotationLocal = async (writes, expectedToken) => {
    if (!snapshotStore.commitPasswordRotation) throw failure(messages.CLOUD_LOCAL, 'CLOUD_LOCAL');
    return snapshotStore.commitPasswordRotation({ expectedToken: expectedToken || (await snapshotStore.snapshot()).token, writes });
  };
  const invalidatePasswordSession = async () => {
    lockGeneration++; clearTimeout(timer); historyPreview = undefined; lastConnectionTest = undefined;
    fullSync?.clearFullDataConflictPreview(); await sessionStore.clear();
    report({ phase: 'locked', unlocked: false, message: messages.CLOUD_LOCKED });
  };
  async function rotationCallbacks(journal, credentials, password, generation, expectedSession) {
    const config = journal.cloud, target = await targetOf(config.profile);
    if (target !== journal.target || !/^[a-f0-9]{32}$/.test(journal.epoch) || journal.version !== 1) throw failure(messages.CLOUD_INVALID, 'CLOUD_INVALID');
    const destination = await rotationConnection(config, credentials, password, journal.epoch, generation, expectedSession);
    const previous = await rotationConnection(config, credentials, password, journal.previous, generation, expectedSession);
    const rootProvider = providerFactory(validateConfig({ ...config.profile, prefix: `${config.profile.prefix}/all-data-v1` }), credentials,
      { signer, beforeRequest: destination.check });
    return { destination,
      async ensure() { await rootProvider.ensurePasswordEpochDirectory?.(journal.epoch); },
      async commit(plan, oldConnection = previous) {
        if (!previous.provider.createPasswordEpoch || !previous.provider.readPasswordEpoch) throw failure(messages.CLOUD_EPOCH_UNSUPPORTED, 'CLOUD_EPOCH_UNSUPPORTED');
        const bytes = encoder.encode(journal.link);
        if (plan.oldLayout === 'v2' && oldConnection === previous) {
          const prefix = epochPrefix(config.profile.prefix, journal.previous);
          oldConnection = { ...previous, provider: providerFactory(validateConfig({ ...config.profile, prefix: `${prefix}/all-data-v2` }), credentials,
            { signer, beforeRequest: previous.check }) };
        }
        const existing = await previous.provider.readPasswordEpoch();
        if (!existing) {
          const names = (await oldConnection.provider.list()).map(item => item.name).sort();
          if (!same(names, [...plan.oldNames].sort())) throw failure(messages.CLOUD_ROTATION_REQUIRED, 'CLOUD_ROTATION_REQUIRED');
        }
        try { await previous.provider.createPasswordEpoch(bytes); }
        catch (cause) {
          const readback = await previous.provider.readPasswordEpoch();
          if (!readback || readback.length !== bytes.length || !readback.every((byte, index) => byte === bytes[index])) throw cause;
        }
        // A valid snapshot name makes old clients include this fence, instead
        // of silently ignoring an unknown control filename.
        await oldConnection.provider.write(plan.guard.name, encoder.encode(plan.guard.body));
        const guard = await oldConnection.provider.read(plan.guard.name);
        if (decoder.decode(guard) !== plan.guard.body) throw failure(messages.CLOUD_INTEGRITY, 'CLOUD_INTEGRITY');
      },
      async finalize(plan) {
        await writeRotationLocal({ [LOCAL_KEY]: config, [FULL_KEY]: plan.metadata, [ROTATION_KEY]: undefined }, plan.snapshotToken);
      },
    };
  }
  const api = {
    loadToolSyncSettings: toolSync.loadToolSyncSettings,
    setToolSyncEnabled: toolSync.setToolSyncEnabled,
    getToolSyncStatus: toolSync.getToolSyncStatus,
    subscribeToolSyncStatus: toolSync.subscribeToolSyncStatus,
    getToolSyncConflicts: toolSync.getToolSyncConflicts,
    useToolSyncConflict: toolSync.useToolSyncConflict,
    syncToolCloudNow: fullData ? () => api.syncCloudNow() : toolSync.syncToolCloudNow,
    async loadCloudSyncSettings() { try { return await inspectSettings(); } catch (cause) { throw publicError(cause); } },
    async testCloudConnection(profile, secrets) {
      const generation = lockGeneration;
      try {
        return await exclusive(async () => {
          lastConnectionTest = undefined;
          let config = await read();
          let savedSession = config.profile ? await currentSession(await targetOf(config.profile)) : null;
          if (!profile && savedSession && needsTokenRefresh(config.profile, savedSession.secrets)) {
            ({ config, session: savedSession } = await activeConnection({ withinLock: true }));
          }
          if (!profile && !savedSession) throw failure(messages.CLOUD_LOCKED, 'CLOUD_LOCKED');
          const checked = validateConfig(profile || config.profile), credentials = secrets || (!profile ? savedSession?.secrets : undefined);
          const session = savedSession && same(checked, config.profile) && same(credentials, savedSession.secrets) ? savedSession : null;
          const testingSession = session ? { ...session, connectionTest: null } : null;
          // Invalidate old proof before a new attempt, including a failed test.
          if (session) {
            if (!same(await currentSession(session.target), session)) throw failure(messages.CLOUD_LOCKED, 'CLOUD_LOCKED');
            await writeSession(testingSession, generation);
          }
          const fingerprint = await hash({ profile: checked, secrets: credentials });
          const check = async () => {
            checkLockGeneration(generation);
            if (session) await checkAccess(config, testingSession);
            else if (!await hasPermission(originOf(checked))) throw failure(messages.CLOUD_PERMISSION, 'CLOUD_PERMISSION');
            checkLockGeneration(generation);
          };
          const result = await probeCloudConnection(checked, credentials, { providerFactory, signer, check, now });
          checkLockGeneration(generation);
          if (session) await writeSession({ ...testingSession, connectionTest: result }, generation);
          checkLockGeneration(generation);
          lastConnectionTest = { fingerprint, result };
          return clone(result);
        });
      } catch (cause) { throw publicError(cause); }
    },
    async saveCloudSyncSettings(profile, secrets, password, { autoSync = false, onlyIfCurrent = false } = {}) {
      const generation = lockGeneration;
      try {
        if (typeof autoSync !== 'boolean' || typeof onlyIfCurrent !== 'boolean') throw failure(tr("自动同步设置无效。"));
        const checked = validateConfig(profile);
        validateCloudPassword(password);
        if (!onlyIfCurrent) providerFactory(checked, secrets, { signer }); // No network request.
        await exclusive(async () => {
          const previous = await read();
          const target = await targetOf(checked);
          if (fullData && !onlyIfCurrent && await snapshotStore.readPasswordRotation?.())
            throw failure(messages.CLOUD_ROTATION_PENDING, 'CLOUD_ROTATION_PENDING');
          if (onlyIfCurrent) {
            const session = await currentSession(target);
            const refreshedSetup = session && isOAuthCloudProvider(checked.provider)
              && session.credentialFingerprint === await hash({ profile: checked, secrets });
            if (!session || !same(previous.profile, checked) || session.password !== password || !same(session.secrets, secrets) && !refreshedSetup) {
              throw failure(messages.CLOUD_LOCKED, 'CLOUD_LOCKED');
            }
            checkLockGeneration(generation);
            await persist({ ...previous, autoSync });
            return;
          }
          if (fullData && previous.profile && await targetOf(previous.profile) === target && previous.credentialEnvelope) {
            const active = await currentSession(target);
            if (active && active.password !== password) throw failure(messages.CLOUD_ROTATION_REQUIRED, 'CLOUD_ROTATION_REQUIRED');
            if (!active) await openCredentials(previous, target, password);
          }
          const guard = fullData ? (action) => fullSync.guardFullDataTarget(target, action) : (action) => action();
          await guard(() => toolSync.guardToolTarget(target, async () => {
            if (previous.metadata && previous.metadata.target !== target) {
              // Switching a target replaces its local causal history. Never let
              // that destroy the only unuploaded/conflicting version after a
              // merge changed the visible navigation state (e.g. delete wins).
              if (previous.metadata.pending) throw failure(messages.CLOUD_TARGET_PENDING, 'CLOUD_TARGET_PENDING');
              if (syncConflicts(previous.metadata.documents).length) throw failure(messages.CLOUD_TARGET_CONFLICTS, 'CLOUD_TARGET_CONFLICTS');
            }
            const credentialEnvelope = await sealCredentials(target, providerSecrets(checked, secrets), password);
            const config = { version: 1, profile: checked, autoSync, metadata: previous.metadata, credentialEnvelope,
              ...(previous.passwordEpoch && previous.metadata?.target === target && { passwordEpoch: previous.passwordEpoch }) };
            config.metadata = await metadataFor(config);
            checkLockGeneration(generation);
            await persist(config);
            const fingerprint = await hash({ profile: checked, secrets });
            await writeSession({ id: crypto.randomUUID(), target: config.metadata.target, secrets: clone(secrets), password,
              credentialFingerprint: fingerprint,
              connectionTest: lastConnectionTest?.fingerprint === fingerprint ? clone(lastConnectionTest.result) : null }, generation);
          }));
        });
        const settings = await inspectSettings({ clearError: true }); schedule(); return settings;
      } catch (cause) { throw publicError(cause); }
    },
    async unlockCloudSync(secrets, password) {
      const generation = lockGeneration;
      try {
        validateCloudPassword(password);
        await exclusive(async () => {
          let config = await read();
          if (!config.profile) throw failure(tr("请先保存云同步配置。"));
          const target = await targetOf(config.profile);
          let journal = fullData ? await snapshotStore.readPasswordRotation?.() : null;
          let credentials, rebinding = false;
          if (journal) {
            if (journal.target !== target || !journal.cloud || !journal.plan) throw failure(messages.CLOUD_ROTATION_PENDING, 'CLOUD_ROTATION_PENDING');
            try { credentials = await openCredentials(journal.cloud, target, password); }
            catch (cause) {
              // Before the cutover only, entering the still-current old
              // password may abandon an interrupted candidate. Never undo an
              // already committed remote generation or discard business data.
              let oldCredentials;
              try { oldCredentials = await openCredentials(config, target, password); }
              catch {
                // A concurrent winning rotation (or a later successor) may
                // use a different password than this device's candidate.
                // Explicit provider credentials plus the authenticated active
                // proof authorize abandoning only our device-local journal.
                const supplied = providerSecrets(config.profile, secrets);
                if (!Object.keys(supplied).length) throw cause;
                const providerAt = base => providerFactory(validateConfig({ ...config.profile, prefix: `${base}/all-data-v1` }), supplied, { signer,
                  beforeRequest: async () => { checkLockGeneration(generation); if (!await hasPermission(originOf(config.profile))) throw failure(messages.CLOUD_PERMISSION, 'CLOUD_PERMISSION'); } });
                const active = await resolvePasswordEpoch({ root: config.profile.prefix, providerAt, target, password, crypto });
                if (!active.epoch) throw cause;
                await writeRotationLocal({ [ROTATION_KEY]: undefined });
                credentials = supplied; rebinding = true; journal = null;
              }
              if (oldCredentials) {
              const prefix = epochPrefix(config.profile.prefix, journal.previous);
              const previous = providerFactory(validateConfig({ ...config.profile, prefix: `${prefix}/all-data-v1` }), oldCredentials, { signer,
                beforeRequest: async () => { checkLockGeneration(generation); if (!await hasPermission(originOf(config.profile))) throw failure(messages.CLOUD_PERMISSION, 'CLOUD_PERMISSION'); } });
              const existing = await previous.readPasswordEpoch();
              if (existing && decoder.decode(existing) === journal.link) throw cause;
              await writeRotationLocal({ [ROTATION_KEY]: undefined });
              credentials = oldCredentials; journal = null;
              }
            }
          }
          if (journal) {
            const temporary = { id: crypto.randomUUID(), target, secrets: credentials, password, rotation: true };
            await writeSession(temporary, generation);
            try {
              const callbacks = await rotationCallbacks(journal, credentials, password, generation, temporary);
              const actual = await snapshotStore.snapshot();
              // Recovery updates only device metadata. Preserve edits made
              // since interruption; their differences remain pending against
              // the verified generation's baseline on the next normal sync.
              const plan = { ...journal.plan, snapshotToken: actual.token };
              await writeRotationLocal({ [ROTATION_KEY]: { ...journal, plan } }, actual.token);
              await fullSync.resumeFullDataPasswordRotation(plan, callbacks);
              config = await read();
            } catch (cause) { await sessionStore.clear(); throw cause; }
          } else if (!credentials && config.credentialEnvelope) {
            try { credentials = await openCredentials(config, target, password); }
            catch (cause) {
              if (!fullData) throw cause;
              const supplied = providerSecrets(config.profile, secrets);
              if (!Object.keys(supplied).length) throw cause;
              providerFactory(config.profile, supplied, { signer }); credentials = supplied; rebinding = true;
            }
          }
          else if (!credentials) {
            if (!secrets) throw failure(messages.CLOUD_CREDENTIALS_REQUIRED, 'CLOUD_CREDENTIALS_REQUIRED');
            providerFactory(config.profile, secrets, { signer });
            credentials = clone(secrets);
          }
          if (fullData) {
            credentials = await refreshUnlockedCredentials(config, credentials, password, generation);
            const providerAt = base => providerFactory(validateConfig({ ...config.profile, prefix: `${base}/all-data-v1` }), credentials, { signer,
              beforeRequest: async () => { checkLockGeneration(generation); if (!await hasPermission(originOf(config.profile))) throw failure(messages.CLOUD_PERMISSION, 'CLOUD_PERMISSION'); } });
            const route = await resolvePasswordEpoch({ root: config.profile.prefix, providerAt, target, password, crypto });
            if (config.passwordEpoch && !route.lineage.includes(config.passwordEpoch)) throw failure(messages.CLOUD_PASSWORD_CHANGED, 'CLOUD_PASSWORD_CHANGED');
            if (rebinding && !route.epoch) throw failure(messages.CLOUD_CREDENTIAL_UNLOCK, 'CLOUD_CREDENTIAL_UNLOCK');
            if ((config.passwordEpoch || null) !== route.epoch) {
              const fullStore = fullSyncStore || snapshotStore.syncMetadataStore, previous = await fullStore?.read();
              config = { ...config, credentialEnvelope: await sealCredentials(target, credentials, password), ...(route.epoch ? { passwordEpoch: route.epoch } : {}) };
              if (!route.epoch) delete config.passwordEpoch;
              // A new branch identity prevents an older device clock from
              // colliding with the same actor already copied into the epoch.
              // Its actual local records remain present for conservative merge.
              const document = { version: 1, actor: crypto.randomUUID().replaceAll('-', '').toLowerCase(), clock: 0, records: {} };
              const rebased = { version: 1, metadata: { target, document, documents: {}, base: {}, pending: null, publishedClock: 0, lastSync: 0,
                ...(route.epoch && { passwordEpoch: route.epoch }) } };
              await writeRotationLocal({ [LOCAL_KEY]: config, [FULL_KEY]: rebased,
                [ARCHIVE_KEY]: { version: 1, target, metadata: previous, reason: 'password-epoch-change' } });
            }
          }
          const fingerprint = await hash({ profile: config.profile, secrets: credentials });
          await writeSession({ id: crypto.randomUUID(), target, secrets: credentials, password,
            credentialFingerprint: fingerprint,
            connectionTest: lastConnectionTest?.fingerprint === fingerprint ? clone(lastConnectionTest.result) : null }, generation);
        });
        const settings = await inspectSettings({ clearError: true }); schedule(); return settings;
      } catch (cause) {
        if (cause?.code === 'CLOUD_PASSWORD_CHANGED') await invalidatePasswordSession();
        throw publicError(cause);
      }
    },
    async changeCloudSyncPassword(currentPassword, newPassword) {
      const generation = lockGeneration;
      try {
        validateCloudPassword(currentPassword); validateCloudPassword(newPassword);
        if (currentPassword === newPassword || !fullSync) throw failure(messages.CLOUD_INVALID, 'CLOUD_INVALID');
        if (flight) await flight;
        return await exclusive(async () => {
          const { config, session } = await activeConnection({ withinLock: true }), target = session.target;
          if (!session || session.password !== currentPassword) throw failure(messages.CLOUD_CREDENTIAL_UNLOCK, 'CLOUD_CREDENTIAL_UNLOCK');
          if (await snapshotStore.readPasswordRotation?.()) throw failure(messages.CLOUD_ROTATION_PENDING, 'CLOUD_ROTATION_PENDING');
          if (config.metadata?.pending) throw failure(messages.CLOUD_ROTATION_REQUIRED, 'CLOUD_ROTATION_REQUIRED');
          if (config.credentialEnvelope) await openCredentials(config, target, currentPassword);
          const credentials = providerSecrets(config.profile, session.secrets);
          const providerAt = base => providerFactory(validateConfig({ ...config.profile, prefix: `${base}/all-data-v1` }), session.secrets, { signer, beforeRequest: () => checkAccess(config, session) });
          const route = await resolvePasswordEpoch({ root: config.profile.prefix, providerAt, target, password: currentPassword, crypto });
          if (!route.provider.createPasswordEpoch || !route.provider.readPasswordEpoch) throw failure(messages.CLOUD_EPOCH_UNSUPPORTED, 'CLOUD_EPOCH_UNSUPPORTED');
          const epoch = uuid().replaceAll('-', '').toLowerCase();
          const cloud = { ...config, passwordEpoch: epoch, credentialEnvelope: await sealCredentials(target, credentials, newPassword) };
          const journal = { version: 1, target, previous: route.epoch, epoch, cloud,
            link: decoder.decode(await createPasswordEpoch(route.epoch, epoch, target, newPassword, crypto)) };
          const callbacks = await rotationCallbacks(journal, credentials, newPassword, generation, session);
          let prepared = false;
          try {
            await fullSync.rotateFullDataPassword(newPassword, { ...callbacks, epoch,
              async prepare(plan) {
                journal.plan = plan;
                if (encoder.encode(JSON.stringify(journal)).length > 16 * 1024 * 1024) throw failure(messages.CLOUD_CAPACITY, 'CLOUD_CAPACITY');
                await writeRotationLocal({ [ROTATION_KEY]: journal }, plan.snapshotToken); prepared = true;
              },
            });
          } finally { if (prepared) await invalidatePasswordSession(); }
          return { requiresUnlock: true, unlocked: false };
        });
      } catch (cause) { throw publicError(cause); }
    },
    async lockCloudSync() {
      lockGeneration++;
      clearTimeout(timer);
      historyPreview = undefined;
      lastConnectionTest = undefined;
      fullSync?.clearFullDataConflictPreview();
      try { await sessionStore.clear(); return await inspectSettings(); } catch (cause) { throw publicError(cause); }
    },
    async useLocalOnlyCloudSync() {
      // Clear access immediately, including checks in already-running work.
      // Keep the target, pending ciphertext and conflicts for an explicit retry.
      await api.lockCloudSync();
      try {
        await exclusive(async () => {
          const config = await read();
          await persist({ ...config, autoSync: false });
        });
        return await inspectSettings();
      } catch (cause) { throw publicError(cause); }
    },
    getCloudSyncStatus() { return clone(status); },
    subscribeCloudSyncStatus(listener) { listeners.add(listener); listener(clone(status)); return () => listeners.delete(listener); },
    clearCloudHistoryPreview(token) { if (historyPreview?.token === token) historyPreview = undefined; },
    async listCloudHistory() {
      try {
        return await exclusive(async () => {
          const { config, session, provider } = await historyAccess();
          const listing = await provider.list();
          if (!Array.isArray(listing) || listing.length > MAX_OBJECTS) throw failure(messages.CLOUD_CAPACITY, 'CLOUD_CAPACITY');
          const seen = new Set(), revisions = new Map(), versions = [];
          for (const item of listing) {
            const identity = parseName(item?.name);
            if (!identity || seen.has(item.name)) throw failure(messages.CLOUD_INTEGRITY, 'CLOUD_INTEGRITY');
            const key = `${identity.actor}:${identity.clock}`;
            if (revisions.has(key) && revisions.get(key) !== identity.digest) throw failure(messages.CLOUD_INTEGRITY, 'CLOUD_INTEGRITY');
            revisions.set(key, identity.digest);
            if (item.size !== undefined && (!Number.isSafeInteger(item.size) || item.size < 1 || item.size > CLOUD_OBJECT_LIMIT)) throw failure(messages.CLOUD_CAPACITY, 'CLOUD_CAPACITY');
            seen.add(item.name); versions.push({ ...identity, name: item.name, bytes: item.size ?? null, own: identity.actor === config.metadata.document.actor });
          }
          await checkAccess(config, session);
          return versions.sort((a, b) => Number(b.own) - Number(a.own) || a.actor.localeCompare(b.actor) || b.clock - a.clock);
        });
      } catch (cause) { throw publicError(cause); }
    },
    async previewCloudHistory(name) {
      try {
        return await exclusive(async () => {
          if (!parseName(name)) throw failure(messages.CLOUD_INTEGRITY, 'CLOUD_INTEGRITY');
          const { config, session, provider } = await historyAccess();
          const revision = await parseRevision(name, await provider.read(name), session.password);
          await checkAccess(config, session);
          const local = await stateStore.loadState();
          const changes = revisionDiff(local, revision), token = uuid();
          const digest = await hash(portableState(local));
          await checkAccess(config, session);
          historyPreview = { token, target: config.metadata.target, revision: local.revision, digest, changes, expiresAt: now() + 600000 };
          return { token, name, revision: local.revision, createdAt: revision.createdAt, legacy: !revision.snapshot, changes: clone(changes) };
        });
      } catch (cause) { throw publicError(cause); }
    },
    async restoreCloudHistory(token, selected) {
      try {
        return await exclusive(async () => {
          const preview = historyPreview;
          const { config, session } = await historyAccess();
          if (!preview || preview.token !== token || preview.target !== config.metadata.target || now() > preview.expiresAt) throw failure(messages.CLOUD_HISTORY_STALE, 'CLOUD_HISTORY_STALE');
          if (config.metadata.pending) throw failure(messages.CLOUD_PENDING, 'CLOUD_PENDING');
          if (!Array.isArray(selected) || !selected.length || new Set(selected).size !== selected.length || selected.some((key) => typeof key !== 'string' || !preview.changes.some((item) => item.key === key))) throw failure(messages.CLOUD_HISTORY_SELECTION, 'CLOUD_HISTORY_SELECTION');
          const local = await stateStore.loadState();
          if (local.revision !== preview.revision || await hash(portableState(local)) !== preview.digest) throw failure(messages.CLOUD_HISTORY_STALE, 'CLOUD_HISTORY_STALE');
          let next;
          try { next = applyRevisionSelection(local, preview.changes, selected); }
          catch { throw failure(messages.CLOUD_HISTORY_SELECTION, 'CLOUD_HISTORY_SELECTION'); }
          await checkAccess(config, session);
          // Navigation storage atomically saves a pre-restore local snapshot.
          // The next ordinary sync authors new operations from this local edit;
          // history clocks and other devices' records are never rolled back.
          const saved = await stateStore.saveState(next, local.revision);
          historyPreview = undefined;
          report({ localChanges: true, message: tr("已恢复所选项目，等待同步。") }); schedule();
          return saved;
        });
      } catch (cause) { throw publicError(cause); }
    },
    async getCloudSyncConflicts() {
      if (fullData) return fullSync.getFullDataConflicts();
      try { const config = await read(); return config.metadata ? syncConflicts(config.metadata.documents) : []; }
      catch (cause) { throw publicError(cause); }
    },
    async getCloudSyncRuns() { return fullSync ? fullSync.getFullDataRuns(await fullTarget()) : []; },
    getCloudSyncTarget: fullTarget,
    acceptBackgroundCloudSyncStatus(value) {
      if (!value || !['syncing', 'saved', 'error', 'locked', 'conflict'].includes(value.phase)) return;
      // The service worker and the visible page can start with different browser locales.
      report({ ...value, ...(typeof value.message === 'string' && { message: tr(value.message) }),
        unlocked: value.phase === 'locked' ? false : status.unlocked, autoSync: status.autoSync });
    },
    async resolveCloudSyncConflicts(choice, options) {
      if (fullSync) return fullSync.resolveFullDataConflicts(choice, options);
      throw failure(messages.CLOUD_INVALID, 'CLOUD_INVALID');
    },
    async previewCloudSyncMerge() {
      if (fullSync) return fullSync.previewFullDataMerge();
      throw failure(messages.CLOUD_INVALID, 'CLOUD_INVALID');
    },
    async applyCloudSyncMerge(options) {
      if (fullSync) return fullSync.applyFullDataMerge(options);
      throw failure(messages.CLOUD_INVALID, 'CLOUD_INVALID');
    },
    async undoCloudSyncMerge() {
      if (fullSync) return fullSync.undoFullDataMerge();
      throw failure(messages.CLOUD_INVALID, 'CLOUD_INVALID');
    },
    async getCloudSyncMergeRecovery() { return fullSync ? fullSync.getFullDataMergeRecovery() : false; },
    async previewCloudSyncConflict(id) {
      if (fullData) return fullSync.previewFullDataConflict(id);
      throw failure(messages.CLOUD_INVALID, 'CLOUD_INVALID');
    },
    async restoreCloudSyncConflict(id, options) {
      if (fullData) return fullSync.restoreFullDataConflict(id, options);
      try {
        return await exclusive(async () => {
          const config = await read();
          if (!config.metadata || config.metadata.pending) throw failure(messages.CLOUD_PENDING, 'CLOUD_PENDING');
          const local = await stateStore.loadState();
          const metadata = config.metadata;
          const document = recordChanges(metadata.document, metadata.base, local, metadata.documents);
          let documents = combineReplicas(metadata.documents, { [document.actor]: document });
          const conflict = syncConflicts(documents).find((item) => item.id === id);
          if (!conflict) throw failure(tr("此冲突版本已处理。"));
          const recovered = recordChanges(document, local, local, documents, { [conflict.key]: conflict.value });
          documents = boundedDocuments(combineReplicas(documents, { [recovered.actor]: recovered }));
          const merged = materializeState(documents, local);
          metadata.document = recovered; metadata.documents = documents;
          // Persist the authored clock before any later upload or UI commit.
          await persist(config);
          applying = true;
          let saved;
          try { saved = await stateStore.saveState(merged, local.revision); } finally { applying = false; }
          metadata.base = portableState(saved);
          await persist(config);
          report({ localChanges: true, conflicts: syncConflicts(documents).length, message: tr("已采用所选版本，等待同步。") });
          schedule();
          return saved;
        });
      } catch (cause) { throw publicError(cause); }
    },
    async syncCloudNow(options) {
      if (fullData) return fullSync.syncFullDataNow(options);
      if (flight) return flight;
      flight = exclusive(async () => {
        const { config, session } = await activeConnection({ withinLock: true });
        config.metadata = await metadataFor(config);
        const metadata = config.metadata;
        report({ phase: 'syncing', message: tr("正在读取并合并加密配置。"), unlocked: true, autoSync: config.autoSync });
        const provider = providerFactory(config.profile, session.secrets, { signer, beforeRequest: () => checkAccess(config, session) });
        const incoming = await fetchDocuments(provider, config, session);
        const receivedOwn = incoming.documents[metadata.document.actor];
        if (receivedOwn && (receivedOwn.clock > metadata.document.clock
          || receivedOwn.clock === metadata.document.clock && !same(receivedOwn, metadata.document))) throw failure(messages.SYNC_DEVICE_CONFLICT, 'SYNC_DEVICE_CONFLICT');
        const received = boundedDocuments(combineReplicas(metadata.documents, incoming.documents, { [metadata.document.actor]: metadata.document }));
        materializeState(received);
        // A timed-out write might already exist remotely. Retry the exact
        // persisted ciphertext and filename before authoring the next clock.
        await publishPending(config, session, provider, incoming.names);
        const local = await stateStore.loadState();
        const before = metadata.base;
        const remoteState = materializeState(received, local);
        const plan = await signer.planSync(await hash(portableState(local)), await hash(before), await hash(portableState(remoteState)));
        // Local edits were made against the last observed causal baseline. The
        // freshly fetched remote versions must not make offline edits appear
        // to have observed and superseded changes the user never saw.
        const document = recordChanges(metadata.document, before, local, metadata.documents);
        const documents = boundedDocuments(combineReplicas(received, { [document.actor]: document }));
        const merged = materializeState(documents, local);
        await checkAccess(config, session);
        metadata.document = document;
        // Received versions become an observed causal baseline only after the
        // corresponding navigation commit succeeds. A revision race must not
        // make a subsequent offline edit supersede unseen cloud changes.
        metadata.documents = combineReplicas(metadata.documents, { [document.actor]: document });
        metadata.base = portableState(local);
        await persist(config);
        let saved = local;
        if (!same(merged, local)) {
          applying = true;
          try { saved = await stateStore.saveState(merged, local.revision); } finally { applying = false; }
        }
        metadata.documents = documents;
        metadata.base = portableState(saved);
        await persist(config);
        if (document.clock > metadata.publishedClock) {
          const plaintext = encoder.encode(JSON.stringify({ format: 'covelet-sync-revision', version: 1, createdAt: now(), document, state: portableState(saved) }));
          if (plaintext.length > CLOUD_PLAINTEXT_LIMIT) throw failure(messages.CLOUD_CAPACITY, 'CLOUD_CAPACITY');
          const bytes = await encryptCloudPayload(plaintext, session.password, { crypto });
          const digest = await signer.sha256(bytes);
          metadata.pending = { name: `covelet-${document.actor}-${document.clock}-${digest}.json`, body: decoder.decode(bytes) };
          await persist(config);
          await publishPending(config, session, provider);
        }
        await checkAccess(config, session);
        metadata.lastSync = now();
        await persist(config);
        await rememberSuccessfulSession(config, session).catch(() => { /* Retain legacy unlock if local migration fails. */ });
        lastObserved = JSON.stringify(portableState(saved));
        lastPull = now();
        await checkAccess(config, session);
        return report({ phase: 'saved', code: null, message: tr("已完成加密配置同步。"), lastSync: metadata.lastSync,
          conflicts: syncConflicts(documents).length, localChanges: false, unlocked: true, autoSync: config.autoSync, plan });
      }).catch((cause) => {
        const safe = publicError(cause);
        return report({ phase: safe.code === 'CLOUD_LOCKED' ? 'locked' : 'error', message: safe.message, code: safe.code,
          downloadOrigin: safe.code === 'CLOUD_DOWNLOAD_PERMISSION' ? safe.downloadOrigin : undefined,
          unlocked: safe.code === 'CLOUD_LOCKED' ? false : status.unlocked, localChanges: true });
      }).finally(() => { flight = undefined; });
      return flight;
    },
    startCloudSync() {
      if (started) return () => api.stopCloudSync();
      started = true;
      if (fullData) {
        fullSync.startFullDataSync();
        inspectSettings().then((settings) => { if (settings.autoSync && settings.unlocked) schedule(); }).catch(() => {});
        return () => api.stopCloudSync();
      }
      toolSync.startToolSync();
      unsubscribe = stateStore.subscribeState?.((state) => {
        if (applying) return;
        try {
          const portable = JSON.stringify(portableState(state));
          if (portable === lastObserved) return;
          lastObserved = portable;
          report({ localChanges: true }); schedule();
        } catch { /* Navigation storage validates its own external changes. */ }
      });
      const refresh = async () => {
        if (!started || eventDocument?.visibilityState === 'hidden' || now() - lastPull < pullInterval) return;
        try { const settings = await inspectSettings(); if (settings.autoSync && settings.unlocked) await api.syncCloudNow(); } catch { /* Leave the prior usable state. */ }
      };
      api._refresh = refresh;
      eventWindow?.addEventListener?.('focus', refresh);
      eventDocument?.addEventListener?.('visibilitychange', refresh);
      interval = setInterval(refresh, pullInterval);
      interval.unref?.();
      inspectSettings().then((settings) => { if (settings.autoSync && settings.unlocked) schedule(); }).catch(() => {});
      return () => api.stopCloudSync();
    },
    stopCloudSync() {
      fullSync?.stopFullDataSync();
      toolSync.stopToolSync();
      started = false; clearTimeout(timer); clearInterval(interval); unsubscribe?.(); unsubscribe = undefined;
      eventWindow?.removeEventListener?.('focus', api._refresh);
      eventDocument?.removeEventListener?.('visibilitychange', api._refresh);
    },
  };
  return api;
}

const cloud = createCloudSync();
export const { loadCloudSyncSettings, testCloudConnection, saveCloudSyncSettings, unlockCloudSync, lockCloudSync, useLocalOnlyCloudSync, syncCloudNow, getCloudSyncStatus,
  changeCloudSyncPassword,
  subscribeCloudSyncStatus, startCloudSync, stopCloudSync, getCloudSyncRuns, getCloudSyncConflicts, previewCloudSyncConflict, restoreCloudSyncConflict,
  getCloudSyncTarget, acceptBackgroundCloudSyncStatus, resolveCloudSyncConflicts,
  previewCloudSyncMerge, applyCloudSyncMerge, undoCloudSyncMerge, getCloudSyncMergeRecovery,
  listCloudHistory, previewCloudHistory, restoreCloudHistory, clearCloudHistoryPreview,
  loadToolSyncSettings, setToolSyncEnabled, getToolSyncStatus, subscribeToolSyncStatus, getToolSyncConflicts, useToolSyncConflict, syncToolCloudNow } = cloud;
