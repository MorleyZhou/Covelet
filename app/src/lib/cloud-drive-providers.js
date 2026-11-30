import { tr } from '../i18n/index.js';
import { fetchWithFirefoxDataConsent } from './firefox-data-consent.js';

// Only encrypted snapshots reach these transports. Service credentials and
// OAuth refresh stay outside portable configuration and snapshot payloads.
const encoder = new TextEncoder(), decoder = new TextDecoder('utf-8', { fatal: true });
const MAX_BODY = 768 * 1024, MAX_RESPONSE = 1024 * 1024, MAX_OBJECTS = 5000;
const EPOCH_FILE = 'password-epoch-v1.json', EPOCH_LIMIT = 64 * 1024;
const GRAPH = 'https://graph.microsoft.com', GOOGLE = 'https://www.googleapis.com';
const DROPBOX = 'https://api.dropboxapi.com', DROPBOX_CONTENT = 'https://content.dropboxapi.com';
const NAME = /^covelet-([a-f0-9]{32})-([1-9][0-9]{0,15})-([a-f0-9]{64})\.json$/;
const safeErrors = new WeakSet();
const error = (message, code) => { const value = Object.assign(Error(message), { code }); safeErrors.add(value); return value; };
export const isDriveProviderError = (value) => safeErrors.has(value);
const invalid = () => error(tr('云存储配置无效，请检查填写内容。'), 'CLOUD_INVALID_CONFIG');
const badResponse = () => error(tr('云存储返回的数据格式无效。'), 'CLOUD_INVALID_RESPONSE');
const limit = () => error(tr('云端快照数量或大小超出安全限制，请使用单独的存储目录。'), 'CLOUD_LIMIT');
const conflict = () => error(tr('云端存在同名但内容不同的快照，已停止写入并保留本地数据。'), 'CLOUD_CONFLICT');
const integrity = () => error(tr('云端快照校验失败，已保留本地数据。'), 'CLOUD_INTEGRITY');
const encode = (value) => encodeURIComponent(value).replace(/[!'()*]/gu, (part) => `%${part.charCodeAt(0).toString(16).toUpperCase()}`);
const asciiJson = (value) => JSON.stringify(value).replace(/[\u007f-\uffff]/g, (part) => `\\u${part.charCodeAt(0).toString(16).padStart(4, '0')}`);
const equal = (a, b) => a.length === b.length && a.every((value, index) => value === b[index]);
const hex = (bytes) => Array.from(bytes, (value) => value.toString(16).padStart(2, '0')).join('');
const json = (bytes) => { try { return JSON.parse(decoder.decode(bytes)); } catch { throw badResponse(); } };
const object = (value) => value && typeof value === 'object' && !Array.isArray(value);
const id = (value) => { if (typeof value !== 'string' || !/^[A-Za-z0-9!._~-]{1,256}$/u.test(value)) throw badResponse(); return value; };
const cursor = (value) => { if (typeof value !== 'string' || !value || value.length > 8192 || /[\u0000-\u001f\u007f]/u.test(value)) throw badResponse(); return value; };
const snapshot = (name) => { const match = typeof name === 'string' && NAME.exec(name); return match && Number.isSafeInteger(Number(match[2])) ? { actor: match[1], digest: match[3] } : null; };
const checkedName = (name) => { const value = snapshot(name); if (!value) throw error(tr('云端快照文件名无效。'), 'CLOUD_INVALID_NAME'); return value; };
const checkedBytes = (value, max = MAX_BODY) => { if (!(value instanceof Uint8Array) || !value.length || value.length > max) throw limit(); return value; };
const checkedSize = (value) => { const number = typeof value === 'string' && /^\d+$/u.test(value) ? Number(value) : value; if (!Number.isSafeInteger(number) || number < 1 || number > MAX_BODY) throw limit(); return number; };
const checkedToken = (value) => {
  if (typeof value !== 'string' || !value || value.length > 16384 || /[^\x21-\x7e]/u.test(value)) throw error(tr('请输入有效的云存储访问凭据。'), 'CLOUD_CREDENTIALS');
  return value;
};

export function validateDriveConfig(input) {
  if (!object(input) || !['onedrive', 'gdrive', 'dropbox'].includes(input.provider)) throw invalid();
  const source = input.prefix ?? 'covelet';
  if (typeof source !== 'string' || source.length > 300 || /[\u0000-\u001f\u007f\\<>:"|?*#%]/u.test(source)) throw invalid();
  const prefix = source.trim().replace(/^\/+|\/+$/gu, '');
  if (!prefix || prefix.split('/').some((part) => !part || part.length > 100 || part.trim() !== part || ['.', '..'].includes(part) || /[. ]$/u.test(part))) throw invalid();
  const profile = { provider: input.provider, prefix };
  if (input.clientId !== undefined && input.clientId !== '') {
    if (typeof input.clientId !== 'string' || input.clientId.length > 256 || !/^[A-Za-z0-9._-]+$/u.test(input.clientId)) throw invalid();
    profile.clientId = input.clientId;
  }
  return profile;
}

export function driveCloudOrigins(input) {
  const profile = validateDriveConfig(input);
  return profile.provider === 'onedrive' ? [GRAPH] : profile.provider === 'gdrive' ? [GOOGLE] : [DROPBOX, DROPBOX_CONTENT];
}

export function isDriveDownloadOrigin(value) {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.username && !url.password && !url.port
      && url.pathname === '/' && !url.search && !url.hash
      && (url.hostname.endsWith('.files.1drv.com') || url.hostname.endsWith('.sharepoint.com'));
  } catch { return false; }
}

function epochBytes(input) {
  const bytes = new Uint8Array(checkedBytes(input, EPOCH_LIMIT)), value = json(bytes);
  if (!object(value) || Object.keys(value).sort().join(',') !== 'format,next,previous,proof,version'
    || value.format !== 'covelet-password-epoch' || value.version !== 1
    || value.previous !== null && (typeof value.previous !== 'string' || !/^[a-f0-9]{32}$/u.test(value.previous))
    || typeof value.next !== 'string' || !/^[a-f0-9]{32}$/u.test(value.next) || value.next === value.previous
    || typeof value.proof !== 'string' || !value.proof) throw badResponse();
  return bytes;
}

async function boundedBody(response, max = MAX_RESPONSE) {
  const advertised = response.headers?.get('content-length');
  if (advertised != null && (!/^\d+$/u.test(advertised) || Number(advertised) > max)) {
    await response.body?.cancel().catch(() => {}); throw limit();
  }
  if (!response.body?.getReader) { const bytes = new Uint8Array(await response.arrayBuffer()); if (bytes.length > max) throw limit(); return bytes; }
  const reader = response.body.getReader(), chunks = []; let length = 0;
  try {
    while (true) {
      const { done, value } = await reader.read(); if (done) break;
      length += value.byteLength; if (length > max) { await reader.cancel(); throw limit(); } chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  const bytes = new Uint8Array(length); let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length; }
  return bytes;
}

function statusError(status) {
  if (status === 401) return error(tr('登录失败。请检查访问令牌。'), 'CLOUD_AUTH');
  if (status === 403) return error(tr('访问被拒绝。请检查令牌权限。'), 'CLOUD_AUTH');
  if (status === 404) return error(tr('无法访问同步文件。请检查存储配置和权限。'), 'CLOUD_NOT_FOUND');
  if ([409, 412].includes(status)) return conflict();
  if (status === 429) return error(tr('云存储请求过于频繁，请稍后再试。'), 'CLOUD_RATE_LIMIT');
  return error(tr('云存储请求未成功，请检查服务配置后重试。'), 'CLOUD_REQUEST_FAILED');
}

export function createDriveProvider(input, secrets, options = {}) {
  const profile = validateDriveConfig(input), origins = driveCloudOrigins(profile);
  // Saving a configuration constructs the transport without doing I/O. Refuse
  // blank credentials there too, even when a renewal callback is available.
  checkedToken(secrets?.token);
  const fetcher = options.fetcher || ((...args) => fetchWithFirefoxDataConsent('cloud', ...args));
  if (typeof fetcher !== 'function' || typeof options.signer?.sha256 !== 'function') throw error(tr('本机同步计算模块尚未准备好。'), 'CLOUD_CRYPTO');
  for (const key of ['getAccessToken', 'hasPermission', 'beforeRequest']) if (options[key] !== undefined && typeof options[key] !== 'function') throw invalid();
  const timeoutMs = Number.isFinite(options.timeoutMs) ? Math.max(1, Math.min(60000, options.timeoutMs)) : 15000;
  async function digest(bytes) {
    const hash = await options.signer.sha256(bytes), value = hash instanceof Uint8Array ? hex(hash) : hash;
    if (typeof value !== 'string' || !/^[a-f0-9]{64}$/u.test(value)) throw error(tr('本机同步计算模块返回无效结果。'), 'CLOUD_CRYPTO');
    return value;
  }
  async function check(origin, download = false) {
    try {
      // Detect a missing per-file CDN grant before the owner's broader guard
      // can reduce it to a generic permission error without the safe origin.
      if (download && !options.hasPermission || options.hasPermission && !await options.hasPermission(origin)) {
        const cause = error(tr('请授权此存储服务的下载域名后重试。'), download ? 'CLOUD_DOWNLOAD_PERMISSION' : 'CLOUD_PERMISSION');
        if (download) cause.downloadOrigin = origin;
        throw cause;
      }
      await options.beforeRequest?.(origin);
    } catch (cause) {
      if (isDriveProviderError(cause)) throw cause;
      if (cause?.code === 'CLOUD_LOCKED') throw error(tr('自定义同步已锁定，已停止网络请求。'), 'CLOUD_LOCKED');
      throw error(tr('云存储访问权限不可用，请重新授权。'), 'CLOUD_PERMISSION');
    }
  }
  async function accessToken() {
    let token;
    try { token = options.getAccessToken ? await options.getAccessToken() : secrets?.token; }
    catch (cause) {
      if (cause?.code === 'CLOUD_LOCKED') throw error(tr('自定义同步已锁定，已停止网络请求。'), 'CLOUD_LOCKED');
      throw error(tr('登录失败。请检查访问令牌。'), 'CLOUD_AUTH');
    }
    return checkedToken(token);
  }
  async function request(method, value, body, headers = {}, { anonymous = false, max = MAX_RESPONSE } = {}) {
    const url = value instanceof URL ? value : new URL(value);
    if (url.protocol !== 'https:' || url.username || url.password || url.hash || !anonymous && !origins.includes(url.origin)) throw invalid();
    if (anonymous && !isDriveDownloadOrigin(url.origin)) throw badResponse();
    const controller = new AbortController(); let timer, expired = false;
    const deadline = new Promise((_, reject) => { timer = setTimeout(() => { expired = true; controller.abort(); reject(error(tr('连接超时。请稍后重试。'), 'CLOUD_TIMEOUT')); }, timeoutMs); });
    try {
      return await Promise.race([(async () => {
        await check(url.origin, anonymous);
        const authorization = anonymous ? {} : { authorization: `Bearer ${await accessToken()}` };
        // Refresh and permission checks can wait. Check again immediately
        // before sending the request so a lock/revocation stops this hop.
        await check(url.origin, anonymous); if (controller.signal.aborted) throw error(tr('连接超时。请稍后重试。'), 'CLOUD_TIMEOUT');
        const response = await fetcher(url.href, { method, body, headers: { ...authorization, ...headers }, signal: controller.signal,
          credentials: 'omit', referrer: '', referrerPolicy: 'no-referrer', redirect: 'error', cache: 'no-store' });
        if (response.redirected || response.type === 'opaqueredirect' || response.url && response.url !== url.href) throw error(tr('云存储返回了不允许的跳转，已停止请求。'), 'CLOUD_REDIRECT');
        const bytes = await boundedBody(response, max);
        if (controller.signal.aborted) throw error(tr('连接超时。请稍后重试。'), 'CLOUD_TIMEOUT');
        return { response, bytes };
      })(), deadline]);
    } catch (cause) {
      if (expired) throw error(tr('连接超时。请稍后重试。'), 'CLOUD_TIMEOUT');
      if (isDriveProviderError(cause)) throw cause;
      throw error(tr('无法连接云存储，请检查网络后重试。'), globalThis.navigator?.onLine === false ? 'CLOUD_OFFLINE' : 'CLOUD_NETWORK');
    } finally { clearTimeout(timer); controller.abort(); }
  }
  async function jsonRequest(method, url, body, headers) {
    const result = await request(method, url, body === undefined ? undefined : encoder.encode(JSON.stringify(body)), { 'content-type': 'application/json', ...headers });
    const parse = result.response.status >= 200 && result.response.status < 300 || result.response.status === 409 && new URL(url).origin === DROPBOX;
    return { ...result, data: parse && result.bytes.length ? json(result.bytes) : null };
  }
  function finalList(files) {
    if (files.length > MAX_OBJECTS) throw limit();
    const actors = new Set();
    return files.filter((file) => { const parsed = snapshot(file.name); if (!parsed) return false; actors.add(parsed.actor); if (actors.size > 100) throw limit(); return true; })
      .map((file) => ({ name: file.name, size: checkedSize(file.size) })).sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
  }
  const epochPrefix = () => { if (!profile.prefix.endsWith('/all-data-v1')) throw invalid(); return profile.prefix.slice(0, -'/all-data-v1'.length); };

  function googleProvider() {
    // Drive filenames aren't unique. Never PATCH an existing file: create
    // immutable media under its own ID and compare all same-name candidates.
    // This cannot implement atomic logical-name control creation or pruning;
    // password rotation and destructive cleanup intentionally stay unsupported.
    const namespace = (prefix = profile.prefix) => digest(encoder.encode(prefix));
    async function files(name, prefix) {
      const space = await namespace(prefix), found = [], ids = new Set(), tokens = new Set(); let token;
      do {
        const url = new URL(`${GOOGLE}/drive/v3/files`);
        url.search = new URLSearchParams({ spaces: 'appDataFolder', pageSize: '100', fields: 'nextPageToken,incompleteSearch,files(id,name,size,mimeType,appProperties)',
          q: `trashed = false and 'appDataFolder' in parents and appProperties has { key='coveletNamespace' and value='${space}' }${name ? ` and name='${name}'` : ''}`, ...(token && { pageToken: token }) });
        const result = await jsonRequest('GET', url);
        if (result.response.status !== 200) throw statusError(result.response.status);
        const data = result.data;
        if (!object(data) || !Array.isArray(data.files) || data.files.length > 100 || data.incompleteSearch === true) throw badResponse();
        for (const file of data.files) {
          if (!object(file) || typeof file.name !== 'string' || file.appProperties?.coveletNamespace !== space || ids.has(id(file.id))) throw badResponse();
          ids.add(file.id); found.push(file); if (found.length > MAX_OBJECTS) throw limit();
        }
        token = data.nextPageToken;
        if (token !== undefined && token !== '') { cursor(token); if (tokens.has(token) || tokens.size >= 50) throw badResponse(); tokens.add(token); }
      } while (token);
      return found;
    }
    async function media(file, max = MAX_BODY) {
      if (file.mimeType !== 'application/octet-stream' && file.mimeType !== 'application/json') throw badResponse();
      const result = await request('GET', `${GOOGLE}/drive/v3/files/${encode(id(file.id))}?alt=media`, undefined, {}, { max });
      if (result.response.status !== 200) throw statusError(result.response.status);
      return checkedBytes(result.bytes, max);
    }
    async function readCandidates(name, prefix, optional = false, max = MAX_BODY) {
      const candidates = await files(name, prefix); if (!candidates.length) { if (optional) return null; throw statusError(404); }
      let bytes;
      for (const file of candidates) {
        if (file.name !== name) throw badResponse();
        const value = await media(file, max);
        if (bytes && !equal(bytes, value)) throw conflict(); bytes = value;
      }
      return bytes;
    }
    return {
      async testConnection() { await files(); },
      async list() {
        const groups = new Map();
        for (const file of await files()) {
          if (!snapshot(file.name)) continue;
          if (!groups.has(file.name)) groups.set(file.name, []); groups.get(file.name).push(file);
        }
        for (const [name, duplicates] of groups) if (duplicates.length > 1) {
          let prior;
          for (const file of duplicates) { const bytes = await media(file); if (await digest(bytes) !== checkedName(name).digest) throw conflict(); if (prior && !equal(prior, bytes)) throw conflict(); prior = bytes; }
        }
        return finalList([...groups.values()].map((items) => items[0]));
      },
      async read(name) { const metadata = checkedName(name), bytes = await readCandidates(name); if (await digest(bytes) !== metadata.digest) throw integrity(); return bytes; },
      async write(name, inputBytes) {
        const metadata = checkedName(name), bytes = new Uint8Array(checkedBytes(inputBytes));
        if (await digest(bytes) !== metadata.digest) throw integrity();
        const existing = await readCandidates(name, undefined, true); if (existing) { if (!equal(existing, bytes)) throw conflict(); return; }
        // A pre-generated ID makes an indeterminate upload safe to reconcile;
        // another device can still create an identical logical-name copy.
        const generated = await jsonRequest('GET', `${GOOGLE}/drive/v3/files/generateIds?count=1&space=appDataFolder`);
        if (generated.response.status !== 200) throw statusError(generated.response.status);
        if (!Array.isArray(generated.data?.ids) || generated.data.ids.length !== 1) throw badResponse();
        const fileId = id(generated.data.ids[0]), boundary = `covelet_${fileId}`;
        const attributes = { id: fileId, name, parents: ['appDataFolder'], mimeType: 'application/octet-stream', appProperties: { coveletNamespace: await namespace() } };
        const body = new Blob([`--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(attributes)}\r\n--${boundary}\r\nContent-Type: application/octet-stream\r\n\r\n`, bytes, `\r\n--${boundary}--\r\n`]);
        let failed;
        try { const result = await request('POST', `${GOOGLE}/upload/drive/v3/files?uploadType=multipart&fields=id`, body, { 'content-type': `multipart/related; boundary=${boundary}` }); if (![200, 201].includes(result.response.status)) throw statusError(result.response.status); }
        catch (cause) { failed = cause; }
        const actual = await readCandidates(name, undefined, true);
        if (actual) { if (!equal(actual, bytes)) throw conflict(); return; }
        if (failed) throw failed; throw badResponse();
      },
      async readPasswordEpoch() { const bytes = await readCandidates(EPOCH_FILE, epochPrefix(), true, EPOCH_LIMIT); return bytes === null ? null : epochBytes(bytes); },
    };
  }

  function dropboxProvider() {
    const path = (prefix = profile.prefix, name) => `/${prefix}${name ? `/${name}` : ''}`;
    function missing(result) { return result.response.status === 409 && result.data?.error?.['.tag'] === 'path' && result.data.error.path?.['.tag'] === 'not_found'; }
    async function metadata(target) {
      const result = await jsonRequest('POST', `${DROPBOX}/2/files/get_metadata`, { path: target, include_deleted: false });
      if (missing(result)) return null;
      if (result.response.status !== 200) throw statusError(result.response.status);
      return result.data;
    }
    function folderMetadata(value, target) { if (!object(value) || value['.tag'] !== 'folder' || value.path_lower !== target.toLowerCase()) throw badResponse(); }
    async function ensure(prefix = profile.prefix) {
      let current = '';
      for (const part of prefix.split('/')) {
        current += `/${part}`;
        const present = await metadata(current);
        if (present) { folderMetadata(present, current); continue; }
        const result = await jsonRequest('POST', `${DROPBOX}/2/files/create_folder_v2`, { path: current, autorename: false });
        if (result.response.status === 200) { folderMetadata(result.data?.metadata, current); continue; }
        if (result.response.status === 409) { const raced = await metadata(current); if (raced) { folderMetadata(raced, current); continue; } }
        throw statusError(result.response.status);
      }
    }
    async function readRaw(name, prefix = profile.prefix, optional = false, max = MAX_BODY) {
      const result = await request('POST', `${DROPBOX_CONTENT}/2/files/download`, undefined, { 'dropbox-api-arg': asciiJson({ path: path(prefix, name) }) }, { max });
      if (result.response.status === 409) {
        const problem = { ...result, data: json(result.bytes) }; if (optional && missing(problem)) return null;
      }
      if (result.response.status !== 200) throw statusError(result.response.status);
      return checkedBytes(result.bytes, max);
    }
    async function create(name, bytes, prefix = profile.prefix) {
      const existing = await readRaw(name, prefix, true); if (existing) { if (!equal(existing, bytes)) throw conflict(); return; }
      await ensure(prefix); let failed;
      try {
        // mode:add + strict_conflict never replaces a same-path file, even
        // identical content; autorename:false preserves the protocol key.
        const result = await request('POST', `${DROPBOX_CONTENT}/2/files/upload`, bytes, { 'content-type': 'application/octet-stream',
          'dropbox-api-arg': asciiJson({ path: path(prefix, name), mode: 'add', autorename: false, strict_conflict: true, mute: true }) });
        if (result.response.status !== 200) throw statusError(result.response.status);
      } catch (cause) { failed = cause; }
      const actual = await readRaw(name, prefix, true);
      if (actual) { if (!equal(actual, bytes)) throw conflict(); return; }
      if (failed) throw failed; throw badResponse();
    }
    return {
      async testConnection() { const result = await jsonRequest('POST', `${DROPBOX}/2/files/list_folder`, { path: '', recursive: false, limit: 1 }); if (result.response.status !== 200 || !Array.isArray(result.data?.entries)) throw statusError(result.response.status); },
      ensureDirectory: () => ensure(), ensureToolDirectory: () => ensure(),
      async list() {
        const found = [], names = new Set(), tokens = new Set(); let token, count = 0;
        do {
          const result = await jsonRequest('POST', `${DROPBOX}/2/files/${token ? 'list_folder/continue' : 'list_folder'}`, token ? { cursor: token } : { path: path(), recursive: false, include_deleted: false, limit: 100 });
          if (!token && missing(result)) return [];
          if (result.response.status !== 200) throw statusError(result.response.status);
          const data = result.data;
          if (!object(data) || !Array.isArray(data.entries) || data.entries.length > 100 || typeof data.has_more !== 'boolean') throw badResponse();
          count += data.entries.length; if (count > MAX_OBJECTS) throw limit();
          for (const file of data.entries) {
            if (!object(file) || typeof file.name !== 'string' || !['file', 'folder'].includes(file['.tag']) || file.path_lower !== path(undefined, file.name).toLowerCase()) throw badResponse();
            if (file['.tag'] !== 'file' || !snapshot(file.name)) continue;
            if (names.has(file.name)) throw badResponse(); names.add(file.name); found.push(file);
          }
          token = data.has_more ? cursor(data.cursor) : null;
          if (token) { if (tokens.has(token) || tokens.size >= 50) throw badResponse(); tokens.add(token); }
        } while (token);
        return finalList(found);
      },
      async read(name) { const parsed = checkedName(name), bytes = await readRaw(name); if (await digest(bytes) !== parsed.digest) throw integrity(); return bytes; },
      async write(name, value) { const parsed = checkedName(name), bytes = new Uint8Array(checkedBytes(value)); if (await digest(bytes) !== parsed.digest) throw integrity(); await create(name, bytes); },
      async readPasswordEpoch() { const bytes = await readRaw(EPOCH_FILE, epochPrefix(), true, EPOCH_LIMIT); return bytes === null ? null : epochBytes(bytes); },
      createPasswordEpoch: (value) => create(EPOCH_FILE, epochBytes(value), epochPrefix()),
      async ensurePasswordEpochDirectory(value) { if (typeof value !== 'string' || !/^[a-f0-9]{32}$/u.test(value)) throw invalid(); await ensure(`${epochPrefix()}/key-${value}/all-data-v1/blobs`); },
    };
  }

  function oneDriveProvider() {
    const base = `${GRAPH}/v1.0/me/drive`;
    const itemUrl = (parent, name) => `${base}/items/${encode(id(parent))}:/${encode(name)}`;
    const select = '?$select=id,name,size,file,folder,remoteItem,@microsoft.graph.downloadUrl';
    function folder(value) { if (!object(value) || !object(value.folder) || value.remoteItem) throw badResponse(); return id(value.id); }
    async function directory(prefix = profile.prefix, create = false) {
      const root = await jsonRequest('GET', `${base}/special/approot${select}`);
      if (root.response.status !== 200) throw statusError(root.response.status);
      let parent = folder(root.data);
      for (const name of prefix.split('/')) {
        let result = await jsonRequest('GET', `${itemUrl(parent, name)}${select}`);
        if (result.response.status === 404 && !create) return null;
        if (result.response.status === 404 && create) {
          result = await jsonRequest('POST', `${base}/items/${encode(parent)}/children?@microsoft.graph.conflictBehavior=fail`, { name, folder: {}, '@microsoft.graph.conflictBehavior': 'fail' });
          if (result.response.status === 409) result = await jsonRequest('GET', `${itemUrl(parent, name)}${select}`);
        }
        if (![200, 201].includes(result.response.status)) throw statusError(result.response.status);
        if (result.data?.name !== name) throw badResponse(); parent = folder(result.data);
      }
      return parent;
    }
    async function readRaw(name, prefix = profile.prefix, optional = false, max = MAX_BODY) {
      const parent = await directory(prefix); if (parent === null) { if (optional) return null; throw statusError(404); }
      const result = await jsonRequest('GET', `${itemUrl(parent, name)}${select}`);
      if (optional && result.response.status === 404) return null;
      if (result.response.status !== 200) throw statusError(result.response.status);
      const file = result.data;
      if (!object(file) || file.name !== name || !object(file.file) || file.folder || file.remoteItem || checkedSize(file.size) > max) throw badResponse(); id(file.id);
      if (typeof file['@microsoft.graph.downloadUrl'] !== 'string' || file['@microsoft.graph.downloadUrl'].length > 16384) throw badResponse();
      let url; try { url = new URL(file['@microsoft.graph.downloadUrl']); } catch { throw badResponse(); }
      // Microsoft documents this browser flow. The short-lived preauthenticated
      // URL isn't persisted, logged, followed as a redirect, or sent a bearer.
      const content = await request('GET', url, undefined, {}, { anonymous: true, max });
      if (content.response.status !== 200) throw statusError(content.response.status);
      const bytes = checkedBytes(content.bytes, max); if (bytes.length !== file.size) throw badResponse(); return bytes;
    }
    async function create(name, bytes, prefix = profile.prefix) {
      const existing = await readRaw(name, prefix, true); if (existing) { if (!equal(existing, bytes)) throw conflict(); return; }
      const parent = await directory(prefix, true); let failed;
      try {
        const result = await request('PUT', `${itemUrl(parent, name)}:/content?@microsoft.graph.conflictBehavior=fail`, bytes, { 'content-type': 'application/octet-stream', 'if-none-match': '*' });
        if (![200, 201].includes(result.response.status)) throw statusError(result.response.status);
      } catch (cause) { failed = cause; }
      const actual = await readRaw(name, prefix, true);
      if (actual) { if (!equal(actual, bytes)) throw conflict(); return; }
      if (failed) throw failed; throw badResponse();
    }
    return {
      async testConnection() { const result = await jsonRequest('GET', `${base}/special/approot${select}`); if (result.response.status !== 200) throw statusError(result.response.status); folder(result.data); },
      ensureDirectory: () => directory(undefined, true), ensureToolDirectory: () => directory(undefined, true),
      async list() {
        const parent = await directory(); if (parent === null) return [];
        const initial = new URL(`${base}/items/${encode(parent)}/children?$select=id,name,size,file,folder,remoteItem&$top=200`);
        const names = new Set(), tokens = new Set(), found = []; let url = initial, count = 0;
        while (url) {
          if (url.origin !== GRAPH || url.pathname !== initial.pathname || url.username || url.password || url.hash || url.href.length > 16384) throw badResponse();
          const result = await jsonRequest('GET', url);
          if (result.response.status !== 200) throw statusError(result.response.status);
          const data = result.data;
          if (!object(data) || !Array.isArray(data.value) || data.value.length > 200) throw badResponse();
          count += data.value.length; if (count > MAX_OBJECTS) throw limit();
          for (const file of data.value) {
            if (!object(file) || typeof file.name !== 'string' || file.remoteItem) throw badResponse(); id(file.id);
            if (!file.file || !snapshot(file.name)) continue;
            if (names.has(file.name)) throw badResponse(); names.add(file.name); found.push(file);
          }
          const next = data['@odata.nextLink'];
          if (next !== undefined && next !== null) { cursor(next); if (tokens.has(next) || tokens.size >= 50) throw badResponse(); tokens.add(next); try { url = new URL(next); } catch { throw badResponse(); } } else url = null;
        }
        return finalList(found);
      },
      async read(name) { const parsed = checkedName(name), bytes = await readRaw(name); if (await digest(bytes) !== parsed.digest) throw integrity(); return bytes; },
      async write(name, value) { const parsed = checkedName(name), bytes = new Uint8Array(checkedBytes(value)); if (await digest(bytes) !== parsed.digest) throw integrity(); await create(name, bytes); },
      async readPasswordEpoch() { const bytes = await readRaw(EPOCH_FILE, epochPrefix(), true, EPOCH_LIMIT); return bytes === null ? null : epochBytes(bytes); },
      createPasswordEpoch: (value) => create(EPOCH_FILE, epochBytes(value), epochPrefix()),
      async ensurePasswordEpochDirectory(value) { if (typeof value !== 'string' || !/^[a-f0-9]{32}$/u.test(value)) throw invalid(); await directory(`${epochPrefix()}/key-${value}/all-data-v1/blobs`, true); },
    };
  }
  return profile.provider === 'gdrive' ? googleProvider() : profile.provider === 'dropbox' ? dropboxProvider() : oneDriveProvider();
}
