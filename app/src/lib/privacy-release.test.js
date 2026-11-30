import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { JSDOM } from 'jsdom';
import { SYNC_PROVIDERS } from './cloud-connection.js';

const packageInfo = JSON.parse(await readFile(new URL('../../package.json', import.meta.url), 'utf8'));
const metadata = JSON.parse(await readFile(new URL('../../../docs/store/firefox-amo.json', import.meta.url), 'utf8'));
const html = await readFile(new URL('../../../site/privacy/index.html', import.meta.url), 'utf8');
const normalize = text => text.replace(/\s+/gu, ' ').trim();
const vendors = { webdav: 'WebDAV', r2: 'R2', oss: 'OSS', github: 'GitHub', gitlab: 'GitLab', s3: 'S3',
  onedrive: 'OneDrive', gdrive: 'Google Drive', dropbox: 'Dropbox' };

test('AMO privacy snapshots match both hosted-policy source articles and the current release', () => {
  const dom = new JSDOM(html);
  try {
    for (const [locale, title] of [['zh-CN', 'zh-title'], ['en-US', 'english']]) {
      const article = dom.window.document.querySelector(`article[aria-labelledby="${title}"]`);
      assert.ok(article, locale + ': hosted policy article');
      const text = [...article.querySelectorAll('h1, h2, h3, p, li')].map(element => element.textContent).join(' ');
      assert.equal(normalize(metadata.policy.privacy_policy[locale]), normalize(text), locale + ': AMO policy must match the policy delivered on the website');
      assert.ok(article.querySelector('.policy-date')?.textContent.includes(packageInfo.version), locale + ': policy covers the current package');
      assert.ok(metadata.version.release_notes[locale]?.includes(packageInfo.version), locale + ': AMO notes describe the submitted version');
    }
  } finally { dom.window.close(); }
});

test('release policy discloses every selectable sync service, identity authorization and refresh tokens', () => {
  for (const locale of ['zh-CN', 'en-US']) {
    const text = metadata.policy.privacy_policy[locale];
    for (const provider of SYNC_PROVIDERS) {
      assert.ok(vendors[provider], 'New providers require a reviewed privacy disclosure: ' + provider);
      assert.ok(text.includes(vendors[provider]), `${locale}: disclose ${vendors[provider]}`);
    }
    assert.match(text, /\bidentity\b/u, locale + ': explain the identity permission');
    assert.match(text, locale === 'zh-CN' ? /刷新令牌/u : /refresh tokens?/iu, locale + ': disclose authorization renewal credentials');
    assert.match(text, locale === 'zh-CN' ? /同步密码.{0,40}加密|加密.{0,40}同步密码/u : /encrypted.{0,50}sync password|sync password.{0,50}encrypt/iu, locale + ': explain local encrypted credential handling');
  }
});
