import test from 'node:test';
import assert from 'node:assert/strict';
import { authorizeCloudDrive, refreshCloudDriveToken, cloudOAuthOrigins, cloudOAuthInfo, isCloudOAuthError } from './cloud-oauth.js';
import { FIREFOX_DATA_PURPOSES } from './firefox-data-consent.js';

const now = () => 1_800_000_000_000;
const access = 'synthetic-access-token', refresh = 'synthetic-refresh-token';
function fixture(provider = 'onedrive') {
  const profile = { provider, clientId: 'public-client-123', prefix: 'covelet' };
  const requests = [], launches = [], fetches = [], checks = [], native = [];
  const api = {
    runtime: { id: 'test-extension', getURL: () => 'chrome-extension://test-extension/', getManifest: () => ({ oauth2: { client_id: 'public-client.apps.googleusercontent.com' } }) },
    permissions: { request: request => { requests.push(request); return Promise.resolve(true); }, contains: async () => true },
    identity: { getRedirectURL: path => 'https://test-extension.chromiumapp.org/' + path,
      launchWebAuthFlow: async options => {
        launches.push(options); const url = new URL(options.url);
        return api.identity.getRedirectURL('covelet-cloud') + '?' + new URLSearchParams({ code: 'synthetic-code', state: url.searchParams.get('state') });
      },
      getAuthToken: async options => { native.push(options); return { token: access, grantedScopes: ['https://www.googleapis.com/auth/drive.appdata'] }; },
      removeCachedAuthToken: async ({ token }) => native.push({ removed: token }),
    },
  };
  const options = { api, now, beforeRequest: async origin => checks.push(origin),
    fetcher: async (url, init) => {
      fetches.push({ url, init });
      return new Response(JSON.stringify({ access_token: access, refresh_token: refresh, expires_in: 3600, token_type: 'bearer' }));
    } };
  return { profile, api, options, requests, launches, fetches, checks, native };
}

for (const provider of ['onedrive', 'dropbox']) test(provider + ' authorization uses public-client S256 PKCE and exact explicit grants', async () => {
  const f = fixture(provider);
  const promise = authorizeCloudDrive(f.profile, f.options);
  assert.equal(f.requests.length, 1, 'request permissions synchronously in the original user click');
  assert.deepEqual(f.requests[0], { permissions: ['identity'], origins: cloudOAuthOrigins(f.profile).map(origin => origin + '/*') });
  const credentials = await promise;
  assert.deepEqual(credentials, { token: access, refreshToken: refresh, expiresAt: String(now() + 3600_000), authMode: 'pkce' });
  assert.equal(f.launches.length, 1);
  assert.equal(f.launches[0].interactive, true);
  const url = new URL(f.launches[0].url), params = new URLSearchParams(f.fetches[0].init.body);
  assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
  assert.equal(url.searchParams.get('response_type'), 'code');
  assert.equal(url.searchParams.get('client_id'), f.profile.clientId);
  assert.match(url.searchParams.get('state'), /^[A-Za-z0-9_-]{43}$/);
  const verifier = params.get('code_verifier');
  assert.match(verifier, /^[A-Za-z0-9_-]{43}$/);
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
  assert.equal(url.searchParams.get('code_challenge'), Buffer.from(digest).toString('base64url'));
  assert.equal(params.get('client_secret'), null);
  assert.equal(params.get('client_id'), f.profile.clientId);
  assert.equal(params.get('code'), 'synthetic-code');
  assert.equal(params.get('redirect_uri'), url.searchParams.get('redirect_uri'));
  assert.equal(f.fetches[0].init.credentials, 'omit');
  assert.equal(f.fetches[0].init.referrerPolicy, 'no-referrer');
  assert.equal(f.fetches[0].init.redirect, 'error');
  assert.equal(f.fetches[0].init.cache, 'no-store');
  assert.ok(f.checks.includes(new URL(f.fetches[0].url).origin));
});

test('OAuth rejects foreign redirects, paths, fragments, missing/duplicate state and code before token exchange', async () => {
  const changes = [
    url => { url.hostname = 'attacker.example'; }, url => { url.pathname += '/extra'; }, url => { url.hash = 'token=unsafe'; },
    url => { url.searchParams.delete('state'); }, url => { url.searchParams.set('state', 'other-state'); },
    url => { url.searchParams.append('state', url.searchParams.get('state')); }, url => { url.searchParams.append('code', 'second-code'); },
  ];
  for (const change of changes) {
    const f = fixture(), launch = f.api.identity.launchWebAuthFlow;
    f.api.identity.launchWebAuthFlow = async input => { const url = new URL(await launch(input)); change(url); return url.href; };
    await assert.rejects(authorizeCloudDrive(f.profile, f.options), error => isCloudOAuthError(error));
    assert.equal(f.fetches.length, 0);
  }
});

test('cancelled authorization ignores a late callback and never exchanges a code', async () => {
  const f = fixture(), controller = new AbortController();
  let complete, entered;
  const launched = new Promise(resolve => { entered = resolve; });
  f.api.identity.launchWebAuthFlow = options => { entered(); return new Promise(resolve => { complete = () => {
    const state = new URL(options.url).searchParams.get('state');
    resolve(f.api.identity.getRedirectURL('covelet-cloud') + '?' + new URLSearchParams({ code: 'late-code', state }));
  }; }); };
  const promise = authorizeCloudDrive(f.profile, { ...f.options, signal: controller.signal });
  await launched; controller.abort();
  await assert.rejects(promise, { code: 'CLOUD_OAUTH_CANCELLED' });
  complete(); await Promise.resolve();
  assert.equal(f.fetches.length, 0);
});

test('missing registration and denied grants do not launch an authorization window', async () => {
  const f = fixture();
  await assert.rejects(authorizeCloudDrive({ ...f.profile, clientId: '' }, f.options), { code: 'CLOUD_OAUTH_CONFIG' });
  assert.equal(f.requests.length, 0);
  f.api.permissions.request = () => Promise.resolve(false);
  await assert.rejects(authorizeCloudDrive(f.profile, f.options), { code: 'CLOUD_PERMISSION' });
  assert.equal(f.launches.length, 0);
});

test('Chromium registration displays the documented callback before optional identity is granted', () => {
  const f = fixture();
  f.api.runtime.id = 'a'.repeat(32);
  f.api.runtime.getURL = () => 'chrome-extension://' + 'a'.repeat(32) + '/';
  delete f.api.identity;
  assert.equal(cloudOAuthInfo(f.profile, { api: f.api }).redirectUri, 'https://' + 'a'.repeat(32) + '.chromiumapp.org/covelet-cloud');
});

test('Firefox authorization requests explicit data and exact hosts while using its required identity API', async () => {
  const f = fixture('dropbox');
  f.api.runtime.getURL = () => 'moz-extension://test-uuid/';
  f.api.permissions.getAll = async () => ({ data_collection: [...FIREFOX_DATA_PURPOSES.cloud] });
  await authorizeCloudDrive(f.profile, f.options);
  assert.deepEqual(f.requests[0], { origins: cloudOAuthOrigins(f.profile).map(origin => origin + '/*'), data_collection: [...FIREFOX_DATA_PURPOSES.cloud] });
  assert.equal(Object.hasOwn(f.requests[0], 'permissions'), false, 'Firefox identity is a required manifest permission');
  assert.equal(f.launches.length, 1);
});

test('token requests time out even if a stalled transport ignores its abort signal', async () => {
  const f = fixture(); let requestSignal;
  const options = { ...f.options, timeoutMs: 10, fetcher: async (_, init) => { requestSignal = init.signal; return new Promise(() => {}); } };
  await assert.rejects(refreshCloudDriveToken(f.profile, { refreshToken: refresh, authMode: 'pkce' }, options), { code: 'CLOUD_OAUTH_TIMEOUT' });
  assert.equal(requestSignal.aborted, true);
});

test('refresh rotates credentials without interactive prompts and preserves omitted refresh tokens', async () => {
  const f = fixture('dropbox'), previous = { token: 'old-token', refreshToken: 'old-refresh', expiresAt: '1', authMode: 'pkce' };
  const credentials = await refreshCloudDriveToken(f.profile, previous, f.options);
  assert.equal(credentials.refreshToken, refresh);
  assert.equal(new URLSearchParams(f.fetches[0].init.body).get('grant_type'), 'refresh_token');
  assert.equal(new URLSearchParams(f.fetches[0].init.body).get('refresh_token'), previous.refreshToken);
  assert.equal(f.requests.length, 0); assert.equal(f.launches.length, 0);
  f.options.fetcher = async () => new Response(JSON.stringify({ access_token: 'next-token', expires_in: 7200, token_type: 'Bearer' }));
  const retained = await refreshCloudDriveToken(f.profile, previous, f.options);
  assert.equal(retained.refreshToken, previous.refreshToken);
  assert.equal(previous.token, 'old-token', 'return new credentials without mutating the caller');
});

test('refresh checks the token origin and lock guard without asking for permissions', async () => {
  const f = fixture(), previous = { token: 'old-token', refreshToken: refresh, authMode: 'pkce' };
  const origins = [];
  await assert.rejects(refreshCloudDriveToken(f.profile, previous, { ...f.options, hasPermission: async origin => { origins.push(origin); return false; } }), { code: 'CLOUD_PERMISSION' });
  assert.deepEqual(origins, ['https://login.microsoftonline.com']);
  assert.equal(f.fetches.length, 0); assert.equal(f.requests.length, 0);
  await assert.rejects(refreshCloudDriveToken(f.profile, previous, { ...f.options, beforeRequest: async () => { throw Object.assign(Error('locked'), { code: 'CLOUD_LOCKED' }); } }), { code: 'CLOUD_LOCKED' });
  assert.equal(f.fetches.length, 0);
});

test('provider failures expose safe messages and bounded token responses', async () => {
  const f = fixture(), previous = { refreshToken: refresh, authMode: 'pkce' };
  for (const response of [new Response('private-token-and-provider-details', { status: 400 }), new Response('not-json-private-token'),
    new Response(JSON.stringify({ access_token: access, expires_in: 3600, token_type: 'mac' })),
    new Response('x'.repeat(65537))]) {
    await assert.rejects(refreshCloudDriveToken(f.profile, previous, { ...f.options, fetcher: async () => response }), error => {
      assert.ok(isCloudOAuthError(error)); assert.doesNotMatch(error.message, /private|synthetic/); return true;
    });
  }
});

test('Google uses configured Chrome identity scopes and silent token renewal without a client secret', async () => {
  const f = fixture('gdrive');
  assert.deepEqual(cloudOAuthInfo(f.profile, { api: f.api, userAgent: 'Chrome/150.0' }), {
    supported: true, configured: true, redirectUri: '', clientId: 'public-client.apps.googleusercontent.com',
  });
  const credentials = await authorizeCloudDrive(f.profile, f.options);
  assert.equal(credentials.authMode, 'chrome-identity');
  assert.equal(credentials.refreshToken, '');
  assert.equal(f.native[0].interactive, true);
  const renewed = await refreshCloudDriveToken(f.profile, credentials, f.options);
  assert.equal(renewed.token, access);
  assert.deepEqual(f.native[1], { removed: access });
  assert.equal(f.native[2].interactive, false);
  assert.equal(f.fetches.length, 0);
  assert.equal(f.launches.length, 0);
});

test('Google native authorization is disabled on Edge and unconfigured builds; manual tokens never silently refresh', async () => {
  const f = fixture('gdrive');
  assert.equal(cloudOAuthInfo(f.profile, { api: f.api, userAgent: 'Chrome/150.0 Edg/150.0' }).supported, false);
  await assert.rejects(authorizeCloudDrive(f.profile, { ...f.options, userAgent: 'Edg/150.0' }), { code: 'CLOUD_OAUTH_GOOGLE_CONFIG' });
  f.api.runtime.getManifest = () => ({});
  assert.equal(cloudOAuthInfo(f.profile, { api: f.api }).configured, false);
  await assert.rejects(authorizeCloudDrive(f.profile, f.options), { code: 'CLOUD_OAUTH_GOOGLE_CONFIG' });
  assert.equal(f.requests.length, 0, 'unsupported or unconfigured identity never prompts for host grants');
  await assert.rejects(refreshCloudDriveToken(f.profile, { token: access, authMode: 'manual' }, f.options), { code: 'CLOUD_AUTH' });
});
