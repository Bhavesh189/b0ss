/*
  SEO checks that need no build: robots.txt, sitemap.xml, the <head> of
  index.html and the route rules in src/config/seo.js.
  Public = home + legal pages; every private app route must be noindex
  and must never appear in the sitemap.
*/
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { LEGAL_PAGES } from '../src/config/app.js';
import { PRIVATE_PREFIXES, PUBLIC_PATHS, ROBOTS_PRIVATE, ROBOTS_PUBLIC, SITE_URL, metaForPath } from '../src/config/seo.js';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (file) => readFileSync(path.join(root, file), 'utf8');

// A sample of real private URLs, including nested ones
const PRIVATE_SAMPLES = [
  '/chat/abc123', '/call', '/goals', '/feed', '/armory', '/library', '/war-room', '/spaces', '/usage', '/admin',
  '/settings', '/settings/wallet', '/settings/armory', '/settings/data',
];

test('robots.txt allows public pages, blocks every private route and points at the sitemap', () => {
  const robots = read('public/robots.txt');
  assert.match(robots, /^User-agent: \*$/m);
  assert.match(robots, /^Allow: \/$/m);
  assert.doesNotMatch(robots, /^Disallow: \/$/m, 'must not block the whole site');
  assert.doesNotMatch(robots, /^Disallow: \/legal/m);
  for (const prefix of PRIVATE_PREFIXES) assert.match(robots, new RegExp(`^Disallow: ${prefix}$`, 'm'), `Disallow ${prefix}`);
  assert.match(robots, /^Sitemap: https:\/\/hackwithai\.xyz\/sitemap\.xml$/m);
});

test('sitemap.xml lists exactly the public pages', () => {
  const sitemap = read('public/sitemap.xml');
  assert.match(sitemap, /^<\?xml version="1.0" encoding="UTF-8"\?>/);
  assert.match(sitemap, /<urlset xmlns="http:\/\/www\.sitemaps\.org\/schemas\/sitemap\/0\.9">/);
  const locs = [...sitemap.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1]);
  assert.deepEqual(locs.sort(), PUBLIC_PATHS.map((p) => `${SITE_URL}${p}`).sort());
  assert.equal(PUBLIC_PATHS.length, 1 + LEGAL_PAGES.length);
});

test('sitemap.xml has no private routes', () => {
  const sitemap = read('public/sitemap.xml');
  for (const prefix of [...PRIVATE_PREFIXES, '/login', '/signup']) {
    assert.ok(!sitemap.includes(`${SITE_URL}${prefix}`), `${prefix} must not be in the sitemap`);
  }
});

test('index.html has title, description, canonical, robots, Open Graph, Twitter, theme-color and JSON-LD', () => {
  const html = read('index.html');
  assert.match(html, /<title>B0SS[^<]*bug bounty[^<]*<\/title>/i);
  const description = html.match(/<meta name="description" content="([^"]+)"/)?.[1] || '';
  assert.ok(description.length >= 70 && description.length <= 170, `description length ${description.length}`);
  assert.match(html, /<meta name="robots" content="index, follow"/);
  assert.match(html, /<link rel="canonical" href="https:\/\/hackwithai\.xyz\/"/);
  assert.match(html, /<meta name="theme-color" content="#[0-9a-f]{6}"/i);
  for (const prop of ['og:type', 'og:site_name', 'og:title', 'og:description', 'og:url', 'og:image']) {
    assert.match(html, new RegExp(`<meta property="${prop}" content="[^"]+"`), prop);
  }
  assert.match(html, /<meta property="og:image" content="https:\/\/hackwithai\.xyz\/og-image\.png"/);
  readFileSync(path.join(root, 'public/og-image.png')); // the image really exists
  for (const name of ['twitter:card', 'twitter:title', 'twitter:description', 'twitter:image']) {
    assert.match(html, new RegExp(`<meta name="${name}" content="[^"]+"`), name);
  }

  const json = html.match(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/)?.[1];
  assert.ok(json, 'JSON-LD block');
  const graph = JSON.parse(json)['@graph'];
  const types = graph.map((node) => node['@type']);
  assert.ok(types.includes('SoftwareApplication') && types.includes('Organization'));
  for (const node of graph) {
    assert.equal(node.name, 'B0SS');
    assert.equal(node.url, SITE_URL);
  }
  // No invented social proof or prices
  assert.doesNotMatch(json, /aggregateRating|"review"|"offers"|"price"/i);
});

test('route meta: home and legal pages are indexable, private routes are noindex, nofollow', () => {
  assert.equal(metaForPath('/').robots, ROBOTS_PUBLIC);
  assert.equal(metaForPath('/').canonical, `${SITE_URL}/`);
  for (const page of LEGAL_PAGES) {
    const meta = metaForPath(`/legal/${page}`);
    assert.equal(meta.robots, ROBOTS_PUBLIC, page);
    assert.equal(meta.canonical, `${SITE_URL}/legal/${page}`);
    assert.match(meta.title, /· B0SS$/);
    assert.ok(meta.description.length > 30);
  }
  for (const url of PRIVATE_SAMPLES) {
    assert.equal(metaForPath(url).robots, ROBOTS_PRIVATE, url);
    assert.equal(metaForPath(`${url}/`).robots, ROBOTS_PRIVATE, `${url}/`);
  }
  // Unknown pages never get indexed either
  assert.equal(metaForPath('/no-such-page').robots, ROBOTS_PRIVATE);
  assert.equal(metaForPath('/legal/unknown').robots, ROBOTS_PRIVATE);
});
