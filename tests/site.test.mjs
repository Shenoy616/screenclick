// Landing page checks: SEO basics, local links, and that the download is current.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, existsSync, mkdtempSync, rmSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, dirname, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const site = join(root, 'landing-page');
const pages = ['index.html', ...readdirSync(join(site, 'guides')).map((f) => `guides/${f}`)];

test('each page has one h1, a canonical URL in the sitemap, and a unique title and description', () => {
  const sitemap = readFileSync(join(site, 'sitemap.xml'), 'utf8');
  const seen = new Set();
  for (const page of pages) {
    const html = readFileSync(join(site, page), 'utf8');
    assert.equal(html.match(/<h1[\s>]/g)?.length, 1, page);
    const canonical = html.match(/rel="canonical" href="([^"]+)"/)?.[1];
    assert.ok(canonical && sitemap.includes(`<loc>${canonical}</loc>`), page);
    for (const re of [/<title>(.*?)<\/title>/, /name="description" content="([^"]+)"/]) {
      const value = html.match(re)?.[1];
      assert.ok(value && !seen.has(value), `${page} ${re}`);
      seen.add(value);
    }
    JSON.parse(html.match(/<script type="application\/ld\+json">(.*?)<\/script>/s)[1]);
  }
});

test('local links point at files that exist', () => {
  for (const page of pages) {
    const html = readFileSync(join(site, page), 'utf8');
    for (const [, href] of html.matchAll(/(?:href|src)="(?!https?:|#|data:)([^"#]+)/g)) {
      assert.ok(existsSync(join(site, dirname(page), href)), `${page} -> ${href}`);
    }
  }
});

test('the download zip matches the extension source', () => {
  const out = mkdtempSync(join(tmpdir(), 'sc-zip-'));
  try {
    execFileSync('unzip', ['-q', join(site, 'screenclick.zip'), '-d', out]);
    const list = (dir) => readdirSync(dir, { recursive: true, withFileTypes: true })
      .filter((e) => e.isFile() && e.name !== '.DS_Store')
      .map((e) => relative(dir, join(e.parentPath, e.name))).sort();
    const src = join(root, 'screenClick');
    assert.deepEqual(list(join(out, 'screenClick')), list(src));
    for (const f of list(src)) {
      assert.ok(readFileSync(join(src, f)).equals(readFileSync(join(out, 'screenClick', f))), f);
    }
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});
