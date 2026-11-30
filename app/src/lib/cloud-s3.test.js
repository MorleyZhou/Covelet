import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, createHmac } from 'node:crypto';
import { cloudOrigin, createCloudProvider, validateCloudConfig } from './cloud-providers.js';

const encoder = new TextEncoder();
const hash = value => createHash('sha256').update(value).digest('hex');
const signer = { sha256: async value => hash(value),
  hmacSha256: async (key, value) => new Uint8Array(createHmac('sha256', key).update(value).digest()) };
const secrets = { accessKeyId: 'SYNTHETIC-ACCESS', secretAccessKey: 'SYNTHETIC-SECRET', sessionToken: 'SYNTHETIC-SESSION' };
const profile = { provider: 's3', endpoint: 'https://minio.example.test:9000', bucket: 'private-sync', region: 'us-east-1', prefix: 'covelet' };
const bytes = encoder.encode('{"encrypted":"synthetic-ciphertext"}');
const name = `covelet-${'a'.repeat(32)}-1-${hash(bytes)}.json`;
const response = (body = '', status = 200) => new Response(body, { status });
const code = expected => error => error.code === expected;
function queue(...responses) {
  const calls = [];
  const fetcher = async (url, options) => {
    calls.push({ url, ...options });
    assert.ok(responses.length, 'unexpected additional request');
    const next = responses.shift();
    if (next instanceof Error) throw next;
    return typeof next === 'function' ? next(url, options) : next;
  };
  return { calls, fetcher };
}
const make = (remote, config = profile, options = {}) => createCloudProvider(config, secrets,
  { signer, fetcher: remote.fetcher, date: '2025-04-11T06:41:24Z', ...options });
const listing = (keys, next) => `<ListBucketResult><IsTruncated>${Boolean(next)}</IsTruncated><EncodingType>url</EncodingType>${keys.map(key =>
  `<Contents><Key>${encodeURIComponent(key)}</Key><Size>${bytes.length}</Size></Contents>`).join('')}${next ? `<NextContinuationToken>${next}</NextContinuationToken>` : ''}</ListBucketResult>`;

test('S3 normalizes explicit HTTPS endpoints, region and path/virtual addressing without credentials', () => {
  assert.deepEqual(validateCloudConfig({ ...profile, endpoint: `${profile.endpoint}/`, prefix: '/保存/', ...secrets }),
    { ...profile, prefix: '保存', addressStyle: 'path' });
  assert.equal(cloudOrigin(profile), profile.endpoint);
  assert.equal(cloudOrigin({ ...profile, endpoint: 'https://s3.eu-central-1.amazonaws.com', addressStyle: 'virtual' }),
    'https://private-sync.s3.eu-central-1.amazonaws.com');
  assert.equal(cloudOrigin({ ...profile, addressStyle: 'virtual' }), 'https://private-sync.minio.example.test:9000');
  assert.equal(validateCloudConfig({ ...profile, bucket: 'private.sync' }).bucket, 'private.sync');
  for (const patch of [{ endpoint: 'http://minio.example.test:9000' }, { endpoint: 'https://host.test/bucket' },
    { endpoint: 'https://user:password@host.test' }, { endpoint: 'https://host.test/?token=secret' },
    { endpoint: 'https://host.test/#fragment' }, { region: '' }, { region: 'us/east/1' }, { region: undefined },
    { addressStyle: 'auto' }, { addressStyle: null }, { bucket: 'ab' }, { bucket: 'a..b' }, { bucket: '192.168.1.1' },
    { endpoint: 'https://127.0.0.1:9000', addressStyle: 'virtual' }, { endpoint: 'https://[::1]:9000', addressStyle: 'virtual' }]) {
    assert.throws(() => validateCloudConfig({ ...profile, ...patch }), code('CLOUD_INVALID_CONFIG'));
  }
});

for (const addressStyle of ['path', 'virtual']) {
  test(`S3 ${addressStyle} addressing signs the actual host, region, payload and conditional create`, async () => {
    const config = { ...profile, addressStyle, region: 'eu-central-1', prefix: '保存/界面' };
    const remote = queue(response('', 404), response());
    await make(remote, config).write(name, bytes);
    assert.equal(remote.calls.length, 2);
    const put = remote.calls[1], url = new URL(put.url);
    assert.equal(url.origin, cloudOrigin(config));
    assert.equal(url.pathname, `${addressStyle === 'path' ? '/private-sync' : ''}/%E4%BF%9D%E5%AD%98/%E7%95%8C%E9%9D%A2/${name}`);
    assert.equal(put.headers['if-none-match'], '*');
    assert.equal(put.headers['x-amz-security-token'], secrets.sessionToken);
    assert.equal(put.headers['x-oss-forbid-overwrite'], undefined);
    // Reconstruct the documented SigV4 canonical request independently of the adapter.
    // https://docs.aws.amazon.com/AmazonS3/latest/API/sig-v4-header-based-auth.html
    const signed = 'content-type;host;if-none-match;x-amz-content-sha256;x-amz-date;x-amz-security-token';
    const canonical = `PUT\n${url.pathname}\n\ncontent-type:application/json\nhost:${url.host}\nif-none-match:*\nx-amz-content-sha256:${hash(bytes)}\nx-amz-date:20250411T064124Z\nx-amz-security-token:${secrets.sessionToken}\n\n${signed}\n${hash(bytes)}`;
    let key = Buffer.from(`AWS4${secrets.secretAccessKey}`);
    for (const part of ['20250411', config.region, 's3', 'aws4_request']) key = createHmac('sha256', key).update(part).digest();
    const scope = `20250411/${config.region}/s3/aws4_request`;
    const signature = createHmac('sha256', key).update(`AWS4-HMAC-SHA256\n20250411T064124Z\n${scope}\n${hash(canonical)}`).digest('hex');
    assert.equal(put.headers.authorization, `AWS4-HMAC-SHA256 Credential=${secrets.accessKeyId}/${scope}, SignedHeaders=${signed}, Signature=${signature}`);
    for (const call of remote.calls) {
      assert.equal(call.credentials, 'omit'); assert.equal(call.redirect, 'error'); assert.equal(call.referrer, '');
      assert.equal(call.cache, 'no-store'); assert.equal(call.url.includes('SYNTHETIC'), false);
    }
  });

  test(`S3 ${addressStyle} listing follows bounded continuation tokens at the exact origin`, async () => {
    const config = { ...profile, addressStyle, prefix: '保存' };
    const remote = queue(response(listing([`保存/${name}`], 'next+token/=')), response(listing([])));
    assert.deepEqual(await make(remote, config).list(), [{ name, size: bytes.length }]);
    assert.equal(new URL(remote.calls[0].url).searchParams.get('prefix'), '保存/');
    assert.equal(new URL(remote.calls[1].url).searchParams.get('continuation-token'), 'next+token/=');
    assert.ok(remote.calls.every(call => new URL(call.url).origin === cloudOrigin(config)));
    const read = queue(response(bytes));
    assert.deepEqual(await make(read, config).read(name), bytes);
  });
}

test('S3 immutable retries never overwrite an existing snapshot and distinguish conflicting bytes', async () => {
  const existing = queue(response(bytes));
  await make(existing).write(name, bytes);
  assert.deepEqual(existing.calls.map(call => call.method), ['GET']);
  for (const status of [409, 412]) {
    const identical = queue(response('', 404), response('', status), response(bytes));
    await make(identical).write(name, bytes);
    assert.deepEqual(identical.calls.map(call => call.method), ['GET', 'PUT', 'GET']);
    const competing = queue(response('', 404), response('', status), response('different ciphertext'));
    await assert.rejects(make(competing).write(name, bytes), code('CLOUD_CONFLICT'));
  }
  const unsupported = queue(response('', 404), response('<Error><Code>NotImplemented</Code></Error>', 501));
  await assert.rejects(make(unsupported).write(name, bytes), code('CLOUD_REQUEST_FAILED'));
  assert.equal(unsupported.calls.filter(call => call.method === 'PUT').length, 1, 'never fall back to unconditional PUT');
});

test('S3 refuses endpoint redirects and validates cancellation immediately before I/O', async () => {
  const redirected = queue({ ...response(), redirected: true, headers: new Headers(), body: null });
  await assert.rejects(make(redirected).list(), code('CLOUD_REDIRECT'));
  const locked = queue();
  await assert.rejects(make(locked, profile, { beforeRequest: () => { throw Error('locked'); } }).list(), code('CLOUD_LOCKED'));
  assert.equal(locked.calls.length, 0);
});

for (const addressStyle of ['path', 'virtual']) {
  test(`S3 ${addressStyle} password epochs use immutable fixed sibling paths and reconcile lost responses`, async () => {
    const epoch = encoder.encode(JSON.stringify({ format: 'covelet-password-epoch', version: 1,
      previous: null, next: 'b'.repeat(32), proof: 'synthetic encrypted password proof' }));
    const remote = queue(response('', 404), Error('lost response with SYNTHETIC-SECRET'), response(epoch));
    const config = { ...profile, addressStyle, prefix: 'covelet/all-data-v1' };
    await make(remote, config).createPasswordEpoch(epoch);
    assert.deepEqual(remote.calls.map(call => call.method), ['GET', 'PUT', 'GET']);
    assert.ok(remote.calls.every(call => new URL(call.url).pathname === `${addressStyle === 'path' ? '/private-sync' : ''}/covelet/password-epoch-v1.json`));
    assert.equal(remote.calls[1].headers['if-none-match'], '*');
    assert.match(remote.calls[1].headers.authorization, /SignedHeaders=.*if-none-match/);
    const conflicting = queue(response('', 404), response('', 412), response(new Uint8Array(epoch.map(value => value === 98 ? 99 : value))));
    await assert.rejects(make(conflicting, config).createPasswordEpoch(epoch), code('CLOUD_CONFLICT'));
  });
}
