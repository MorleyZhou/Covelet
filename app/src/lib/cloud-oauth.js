import { tr } from '../i18n/index.js';
import { getExtensionApi, extensionRoot } from './extension-api.js';
import { FIREFOX_DATA_PURPOSES, isFirefoxDataConsentRuntime, hasFirefoxDataConsent, fetchWithFirefoxDataConsent } from './firefox-data-consent.js';

// Public clients only. Tokens, authorization codes and PKCE material never
// enter local/portable storage here; cloud-sync seals returned credentials.
const providers = Object.freeze({
  onedrive: Object.freeze({ authorize: 'https://login.microsoftonline.com/common/oauth2/v2.0/authorize',
    token: 'https://login.microsoftonline.com/common/oauth2/v2.0/token',
    scopes: ['https://graph.microsoft.com/Files.ReadWrite.AppFolder', 'offline_access'],
    origins: ['https://login.microsoftonline.com', 'https://graph.microsoft.com'] }),
  gdrive: Object.freeze({ scopes: ['https://www.googleapis.com/auth/drive.appdata'], origins: ['https://www.googleapis.com'] }),
  dropbox: Object.freeze({ authorize: 'https://www.dropbox.com/oauth2/authorize', token: 'https://api.dropboxapi.com/oauth2/token',
    scopes: ['files.metadata.read', 'files.content.read', 'files.content.write'],
    origins: ['https://www.dropbox.com', 'https://api.dropboxapi.com', 'https://content.dropboxapi.com'] }),
});
const safeErrors = new WeakSet();
function failure(code, message) {
  const error = Object.assign(new Error(message), { code }); safeErrors.add(error); return error;
}
const cancelled = () => failure('CLOUD_OAUTH_CANCELLED', tr('已取消存储授权。'));
const invalid = () => failure('CLOUD_OAUTH_CONFIG', tr('请先配置此存储的公开客户端 ID，并登记显示的回调地址。'));
const denied = () => failure('CLOUD_PERMISSION', tr('尚未授权访问这个云服务，请先在设置中授权。'));
const tokenFailure = () => failure('CLOUD_AUTH', tr('存储授权已失效，请重新连接账户。'));
export const isCloudOAuthError = error => safeErrors.has(error);
export const isOAuthCloudProvider = provider => Object.hasOwn(providers, provider);
function config(profile) { if (!isOAuthCloudProvider(profile?.provider)) throw invalid(); return providers[profile.provider]; }
export function cloudOAuthOrigins(profile) { return [...config(profile).origins]; }
export function cloudOAuthRedirect({ api = getExtensionApi() } = {}) {
  try {
    let value = api?.identity?.getRedirectURL?.('covelet-cloud');
    // Chrome exposes no identity namespace before its optional permission.
    // This is the API's documented URL pattern, derived only from this app.
    if (!value && extensionRoot(api)?.protocol === 'chrome-extension:' && /^[a-p]{32}$/.test(api.runtime.id)) {
      value = `https://${api.runtime.id}.chromiumapp.org/covelet-cloud`;
    }
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) return '';
    return url.href;
  } catch { return ''; }
}
function publicClientId(profile) {
  const value = profile?.clientId;
  if (typeof value !== 'string' || !/^[A-Za-z0-9._-]{3,256}$/.test(value)) throw invalid();
  return value;
}
export function cloudOAuthInfo(profile, { api = getExtensionApi(), userAgent = globalThis.navigator?.userAgent || '' } = {}) {
  config(profile);
  const available = Boolean(api?.runtime?.id && api?.permissions?.request);
  if (profile.provider === 'gdrive') {
    const clientId = api?.runtime?.getManifest?.()?.oauth2?.client_id || '';
    return { supported: available && !isFirefoxDataConsentRuntime({ api }) && !/Edg(?:A|iOS)?\//.test(userAgent),
      configured: /^[A-Za-z0-9._-]+\.apps\.googleusercontent\.com$/.test(clientId), redirectUri: '', clientId };
  }
  let clientId = '';
  try { clientId = publicClientId(profile); } catch { /* Manual access tokens need no app registration. */ }
  return { supported: available, configured: Boolean(clientId), redirectUri: cloudOAuthRedirect({ api }), clientId };
}
function tokenString(value) { return typeof value === 'string' && /^[\x21-\x7e]{1,16384}$/.test(value); }
function checkSignal(signal) { if (signal?.aborted) throw cancelled(); }
async function abortable(promise, signal) {
  checkSignal(signal);
  if (!signal) return promise;
  let abort;
  const interruption = new Promise((_, reject) => { abort = () => reject(cancelled()); signal.addEventListener('abort', abort, { once: true }); });
  try { return await Promise.race([promise, interruption]); }
  finally { signal.removeEventListener('abort', abort); }
}
const base64url = bytes => btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
function randomString(crypto) { return base64url(crypto.getRandomValues(new Uint8Array(32))); }
async function permission(origin, { api, hasPermission, beforeRequest, signal }) {
  checkSignal(signal);
  await beforeRequest?.(origin);
  checkSignal(signal);
  const granted = hasPermission ? await hasPermission(origin) : await api?.permissions?.contains?.({ origins: [`${origin}/*`] });
  if (!granted) throw denied();
  if (!await hasFirefoxDataConsent('cloud', { api })) throw denied();
  await beforeRequest?.(origin);
  checkSignal(signal);
}
function tokenResult(data, previous, now) {
  if (!data || !tokenString(data.access_token) || data.token_type?.toLowerCase() !== 'bearer') throw tokenFailure();
  const seconds = Number(data.expires_in);
  if (!Number.isFinite(seconds) || seconds <= 0 || seconds > 31 * 24 * 60 * 60
    || data.refresh_token !== undefined && !tokenString(data.refresh_token)) throw tokenFailure();
  return { token: data.access_token, refreshToken: data.refresh_token ?? previous?.refreshToken ?? '',
    expiresAt: String(now() + Math.floor(seconds * 1000)), authMode: 'pkce' };
}
async function tokenRequest(profile, params, previous, options) {
  const controller = new AbortController(), upstream = options.signal;
  const abort = () => controller.abort(); let timedOut = false;
  const timeoutMs = Math.min(60_000, Math.max(1, Number(options.timeoutMs) || 15_000));
  const timer = setTimeout(() => { timedOut = true; controller.abort(); }, timeoutMs);
  upstream?.addEventListener('abort', abort, { once: true });
  if (upstream?.aborted) abort();
  try { return await abortable(performTokenRequest(profile, params, previous, { ...options, signal: controller.signal }), controller.signal); }
  catch (error) {
    if (timedOut) throw failure('CLOUD_OAUTH_TIMEOUT', tr('存储授权请求超时，请重试。'));
    if (upstream?.aborted) throw cancelled();
    if (isCloudOAuthError(error) || error?.code === 'CLOUD_LOCKED' || error?.code === 'CLOUD_PERMISSION') throw error;
    throw failure('CLOUD_REQUEST_FAILED', tr('云服务请求未成功，请检查配置和网络后重试。'));
  } finally { clearTimeout(timer); upstream?.removeEventListener('abort', abort); }
}
async function performTokenRequest(profile, params, previous, options) {
  const { api, now, signal, beforeRequest } = options;
  const endpoint = config(profile).token, origin = new URL(endpoint).origin;
  await permission(origin, options);
  let response;
  try {
    response = await (options.fetcher || ((url, init) => fetchWithFirefoxDataConsent('cloud', url, init, { api })))(endpoint, {
      method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: params.toString(),
      credentials: 'omit', referrerPolicy: 'no-referrer', redirect: 'error', cache: 'no-store', signal,
    });
  } catch (error) {
    checkSignal(signal);
    if (isCloudOAuthError(error)) throw error;
    throw failure('CLOUD_REQUEST_FAILED', tr('云服务请求未成功，请检查配置和网络后重试。'));
  }
  checkSignal(signal);
  await beforeRequest?.(origin);
  if (!response?.ok) throw tokenFailure();
  const length = response.headers?.get('content-length');
  if (length !== null && length !== undefined && (!/^\d+$/.test(length) || Number(length) > 64 * 1024)) throw tokenFailure();
  // OAuth responses are tiny; bound streaming as well as advertised lengths.
  let bytes;
  if (response.body?.getReader) {
    const reader = response.body.getReader(), chunks = []; let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read(); if (done) break;
        total += value.byteLength;
        if (total > 64 * 1024) { await reader.cancel(); throw tokenFailure(); }
        chunks.push(value);
      }
    } finally { reader.releaseLock(); }
    bytes = new Uint8Array(total); let offset = 0;
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  } else { bytes = new Uint8Array(await response.arrayBuffer()); if (bytes.length > 64 * 1024) throw tokenFailure(); }
  let data;
  try { data = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); }
  catch { throw tokenFailure(); }
  finally { bytes.fill(0); }
  checkSignal(signal);
  await beforeRequest?.(origin);
  return tokenResult(data, previous, now);
}
function parseRedirect(value, redirect, state) {
  let url;
  try { url = new URL(value); } catch { throw failure('CLOUD_OAUTH_REDIRECT', tr('存储授权回调地址不匹配，请重新授权。')); }
  const expected = new URL(redirect);
  if (url.origin !== expected.origin || url.pathname !== expected.pathname || url.username || url.password || url.hash) {
    throw failure('CLOUD_OAUTH_REDIRECT', tr('存储授权回调地址不匹配，请重新授权。'));
  }
  if (url.searchParams.getAll('state').length !== 1 || url.searchParams.get('state') !== state) {
    throw failure('CLOUD_OAUTH_STATE', tr('存储授权校验失败，请重新授权。'));
  }
  if (url.searchParams.has('error')) {
    if (url.searchParams.get('error') === 'access_denied') throw cancelled();
    throw tokenFailure();
  }
  const code = url.searchParams.get('code');
  if (url.searchParams.getAll('code').length !== 1 || !tokenString(code) || code.length > 4096) throw tokenFailure();
  return code;
}
function optionsFor(options) { return { ...options, api: options.api || getExtensionApi(), crypto: options.crypto || globalThis.crypto, now: options.now || Date.now }; }
async function googleToken(profile, previous, options, interactive) {
  const { api, signal, now } = options;
  const clientId = api?.runtime?.getManifest?.()?.oauth2?.client_id;
  if (typeof clientId !== 'string' || !/^[A-Za-z0-9._-]+\.apps\.googleusercontent\.com$/.test(clientId)
    || !cloudOAuthInfo(profile, { api, userAgent: options.userAgent }).supported
    || typeof api?.identity?.getAuthToken !== 'function') throw failure('CLOUD_OAUTH_GOOGLE_CONFIG', tr('Google Drive 账户授权需要配置 Chrome 扩展客户端 ID；其他浏览器可填写访问令牌。'));
  await permission('https://www.googleapis.com', options);
  if (previous?.token && api.identity.removeCachedAuthToken) await api.identity.removeCachedAuthToken({ token: previous.token });
  let result;
  try { result = await abortable(api.identity.getAuthToken({ interactive, scopes: [...providers.gdrive.scopes], enableGranularPermissions: true }), signal); }
  catch (error) { if (isCloudOAuthError(error)) throw error; throw tokenFailure(); }
  await options.beforeRequest?.('https://www.googleapis.com');
  checkSignal(signal);
  const token = typeof result === 'string' ? result : result?.token;
  if (!tokenString(token) || result?.grantedScopes && !providers.gdrive.scopes.every(scope => result.grantedScopes.includes(scope))) throw tokenFailure();
  return { token, refreshToken: '', expiresAt: String(now() + 45 * 60 * 1000), authMode: 'chrome-identity' };
}

// Call directly from an explicit authorize click. The grant request is made
// synchronously, before PKCE hashing, consent checks or browser navigation.
export function authorizeCloudDrive(profile, input = {}) {
  const options = optionsFor(input), { api, signal, crypto } = options;
  let provider, clientId, grant;
  try {
    provider = config(profile); checkSignal(signal);
    if (profile.provider !== 'gdrive') clientId = publicClientId(profile);
    else {
      const info = cloudOAuthInfo(profile, { api, userAgent: options.userAgent });
      if (!info.supported || !info.configured) throw failure('CLOUD_OAUTH_GOOGLE_CONFIG', tr('Google Drive 账户授权需要配置 Chrome 扩展客户端 ID；其他浏览器可填写访问令牌。'));
    }
    if (!api?.runtime?.id || typeof api.permissions?.request !== 'function') throw invalid();
    const firefox = isFirefoxDataConsentRuntime({ api });
    const request = { ...(!firefox && { permissions: ['identity'] }), origins: provider.origins.map(origin => `${origin}/*`) };
    if (firefox) request.data_collection = [...FIREFOX_DATA_PURPOSES.cloud];
    grant = api.permissions.request(request);
  } catch (error) { return Promise.reject(isCloudOAuthError(error) ? error : invalid()); }
  return (async () => {
    if (!await abortable(Promise.resolve(grant), signal)) throw denied();
    if (profile.provider === 'gdrive') return googleToken(profile, null, options, true);
    const redirect = cloudOAuthRedirect({ api });
    if (!redirect || typeof api.identity?.launchWebAuthFlow !== 'function') throw invalid();
    const state = randomString(crypto), verifier = randomString(crypto);
    const challenge = base64url(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier))));
    checkSignal(signal);
    const authorize = new URL(provider.authorize);
    authorize.search = new URLSearchParams({ client_id: clientId, response_type: 'code', redirect_uri: redirect,
      scope: provider.scopes.join(' '), state, code_challenge: challenge, code_challenge_method: 'S256',
      ...(profile.provider === 'onedrive' ? { response_mode: 'query' } : { token_access_type: 'offline' }) }).toString();
    await permission(authorize.origin, options);
    let result;
    try { result = await abortable(api.identity.launchWebAuthFlow({ url: authorize.href, interactive: true }), signal); }
    catch (error) {
      if (isCloudOAuthError(error)) throw error;
      if (/cancel|closed|approve|denied|abort/i.test(error?.message || '')) throw cancelled();
      throw failure('CLOUD_OAUTH_FAILED', tr('存储授权未完成，请重试。'));
    }
    checkSignal(signal);
    const code = parseRedirect(result, redirect, state);
    return tokenRequest(profile, new URLSearchParams({ client_id: clientId, grant_type: 'authorization_code',
      code, redirect_uri: redirect, code_verifier: verifier }), null, options);
  })().catch(error => { if (isCloudOAuthError(error)) throw error; checkSignal(signal); throw tokenFailure(); });
}

// No permission prompts or interactive sign-in during synchronization. A
// rotated refresh token must be sealed by the caller before using its result.
export async function refreshCloudDriveToken(profile, secrets, input = {}) {
  const options = optionsFor(input);
  config(profile); checkSignal(options.signal);
  if (profile.provider === 'gdrive' && secrets?.authMode === 'chrome-identity') return googleToken(profile, secrets, options, false);
  if (secrets?.authMode !== 'pkce' || !tokenString(secrets?.refreshToken) || profile.provider === 'gdrive') throw tokenFailure();
  const clientId = publicClientId(profile);
  return tokenRequest(profile, new URLSearchParams({ client_id: clientId, grant_type: 'refresh_token', refresh_token: secrets.refreshToken,
    ...(profile.provider === 'onedrive' ? { scope: providers.onedrive.scopes.join(' ') } : {}) }), secrets, options);
}
