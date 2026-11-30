import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
const encoder = new TextEncoder();
const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');
const reply = (data, status = 200, headers) => new Response(typeof data === 'string' || data instanceof Uint8Array ? data : JSON.stringify(data), { status, headers });
const notFound = () => reply({ error: { '.tag': 'path', path: { '.tag': 'not_found' } } }, 409);
export function dropboxFixture(patch = {}) {
  const files = new Map(), directories = new Set(['/covelet', '/covelet/all-data-v1']), calls = [];
  let race = patch.race, loseResponse = patch.loseResponse;
  const file = (path, bytes) => ({ '.tag': 'file', name: path.split('/').at(-1), size: bytes.length, path_lower: path.toLowerCase() });
  const fetcher = async (value, init) => {
    const url = new URL(value), route = url.pathname;
    const data = url.origin === 'https://api.dropboxapi.com' && init.body ? JSON.parse(new TextDecoder().decode(init.body)) : null;
    calls.push({ url, init });
    assert.equal(init.headers.authorization, `Bearer ${patch.token ?? 'token'}`);
    if (route.endsWith('/download')) { const arg = JSON.parse(init.headers['dropbox-api-arg']); return files.has(arg.path) ? reply(files.get(arg.path)) : notFound(); }
    if (route.endsWith('/upload')) {
      const arg = JSON.parse(init.headers['dropbox-api-arg']);
      assert.equal(arg.mode, 'add'); assert.equal(arg.autorename, false); assert.equal(arg.strict_conflict, true);
      if (race) { files.set(arg.path, race); race = null; }
      if (files.has(arg.path)) return reply({ error: { '.tag': 'path', path: { '.tag': 'conflict' } } }, 409);
      files.set(arg.path, new Uint8Array(init.body));
      if (loseResponse) { loseResponse = false; throw Error('private path/token must not escape'); }
      return reply(file(arg.path, files.get(arg.path)));
    }
    if (route.endsWith('/get_metadata')) {
      if (directories.has(data.path)) return reply({ '.tag': 'folder', path_lower: data.path.toLowerCase() });
      if (files.has(data.path)) return reply(file(data.path, files.get(data.path))); return notFound();
    }
    if (route.endsWith('/create_folder_v2')) { if (files.has(data.path)) return reply({ error: { '.tag': 'path', path: { '.tag': 'conflict' } } }, 409); directories.add(data.path); return reply({ metadata: { '.tag': 'folder', path_lower: data.path.toLowerCase() } }); }
    if (route.endsWith('/list_folder')) {
      if (data.path && !directories.has(data.path)) return notFound();
      return reply({ entries: [...files].filter(([path]) => path.slice(0, path.lastIndexOf('/')) === data.path).map(([path, bytes]) => file(path, bytes)), has_more: false, cursor: 'done' });
    }
    throw Error(`unexpected fixture request ${route}`);
  };
  return { files, directories, calls, fetcher };
}

export function googleFixture(patch = {}) {
  const files = new Map(), calls = []; let serial = 0, race = patch.race, loseResponse = patch.loseResponse;
  const space = digest(encoder.encode('covelet/all-data-v1'));
  const add = (id, name, bytes, namespace = space) => files.set(id, { id, name, size: String(bytes.length), mimeType: 'application/octet-stream', appProperties: { coveletNamespace: namespace }, bytes });
  const fetcher = async (value, init) => {
    const url = new URL(value); calls.push({ url, init }); assert.equal(init.headers.authorization, `Bearer ${patch.token ?? 'token'}`);
    if (url.pathname === '/drive/v3/files/generateIds') return reply({ ids: [`generated-${++serial}`] });
    if (url.pathname === '/drive/v3/files') {
      const q = url.searchParams.get('q'), namespace = /value='([a-f0-9]+)'/u.exec(q)?.[1], name = / and name='([^']+)'/u.exec(q)?.[1];
      return reply({ files: [...files.values()].filter((file) => file.appProperties.coveletNamespace === namespace && (!name || name === file.name)).map(({ bytes, ...file }) => file) });
    }
    if (url.pathname.startsWith('/drive/v3/files/')) { const file = files.get(url.pathname.split('/').at(-1)); return file ? reply(file.bytes) : reply({}, 404); }
    if (url.pathname === '/upload/drive/v3/files') {
      assert.equal(init.method, 'POST');
      const source = Buffer.from(await init.body.arrayBuffer()), boundary = init.headers['content-type'].split('boundary=')[1];
      const headEnd = source.indexOf('\r\n\r\n') + 4, metadataEnd = source.indexOf(`\r\n--${boundary}`, headEnd);
      const attributes = JSON.parse(source.subarray(headEnd, metadataEnd).toString('utf8'));
      const bodyStart = source.indexOf('\r\n\r\n', metadataEnd) + 4, bodyEnd = source.lastIndexOf(`\r\n--${boundary}--`);
      const bytes = new Uint8Array(source.subarray(bodyStart, bodyEnd));
      if (race) { add('racer', attributes.name, race); race = null; }
      add(attributes.id, attributes.name, bytes, attributes.appProperties.coveletNamespace);
      if (loseResponse) { loseResponse = false; throw Error('lost create response with private details'); }
      return reply({ id: attributes.id });
    }
    throw Error(`unexpected fixture request ${url.pathname}`);
  };
  return { files, calls, add, fetcher, space };
}

export function oneDriveFixture(patch = {}) {
  const items = new Map([['root', { id: 'root', name: 'Covelet', folder: {} }], ['base', { id: 'base', name: 'covelet', folder: {}, parent: 'root' }],
    ['indexes', { id: 'indexes', name: 'all-data-v1', folder: {}, parent: 'base' }]]), calls = [];
  let serial = 0, race = patch.race;
  const metadata = (item) => ({ ...item, bytes: undefined, ...(item.file && { '@microsoft.graph.downloadUrl': `https://download.files.1drv.com/${item.id}?private=preauth-secret` }) });
  const fetcher = async (value, init) => {
    const url = new URL(value); calls.push({ url, init });
    if (url.hostname === 'download.files.1drv.com') { assert.equal(init.headers.authorization, undefined); return reply(items.get(url.pathname.slice(1)).bytes); }
    assert.equal(url.origin, 'https://graph.microsoft.com'); assert.equal(init.headers.authorization, `Bearer ${patch.token ?? 'token'}`);
    if (url.pathname.endsWith('/special/approot')) return reply(metadata(items.get('root')));
    const path = /\/items\/([^/:]+):\/([^/]+)(:\/content)?$/u.exec(url.pathname);
    if (path) {
      const parent = decodeURIComponent(path[1]), name = decodeURIComponent(path[2].replace(/:$/u, ''));
      const existing = [...items.values()].find((item) => item.parent === parent && item.name === name);
      if (init.method === 'GET') return existing ? reply(metadata(existing)) : reply({}, 404);
      if (init.method === 'PUT') {
        assert.equal(url.searchParams.get('@microsoft.graph.conflictBehavior'), 'fail'); assert.equal(init.headers['if-none-match'], '*');
        if (existing) return reply({}, 409);
        const bytes = race || new Uint8Array(init.body); race = null;
        const item = { id: `file-${++serial}`, parent, name, file: {}, size: bytes.length, bytes }; items.set(item.id, item);
        return reply(metadata(item), 201);
      }
    }
    const children = /\/items\/([^/]+)\/children$/u.exec(url.pathname);
    if (children) {
      const parent = decodeURIComponent(children[1]);
      if (init.method === 'GET') return reply({ value: [...items.values()].filter((item) => item.parent === parent).map(metadata), ...(patch.nextLink && { '@odata.nextLink': patch.nextLink }) });
      const data = JSON.parse(new TextDecoder().decode(init.body)), item = { id: `folder-${++serial}`, parent, name: data.name, folder: {} }; items.set(item.id, item); return reply(metadata(item), 201);
    }
    throw Error(`unexpected fixture request ${url.pathname}`);
  };
  return { items, calls, fetcher };
}
