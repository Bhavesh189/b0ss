/*
  static-routes.mjs — runs after `vite build`.

  GitHub Pages has no SPA routing: a direct visit to /legal/privacy used to be
  answered by 404.html (the app still loaded, but with HTTP status 404). Google's
  OAuth consent screen and search engines read that status, so every legal page
  gets its own dist/legal/<page>.html:
    - HTTP 200 on direct load (written as legal/<page>.html: no trailing-slash redirect),
    - the real policy text already in the HTML (readable with JavaScript off,
      and by crawlers), from the same source the app uses (src/content/legal.js),
    - its own <title>, description, canonical URL and og:url / og:title.
  The React app boots on top and replaces the static text with the normal page.
  Fixed app routes (/settings/wallet, /armory, …) get a copy of the shell with
  their own title and `noindex, nofollow` (they are private).
  All head values come from src/config/seo.js, the same source RouteMeta uses.
*/
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CONTACT_EMAIL, LEGAL_CONTENT, LEGAL_UPDATED } from '../src/content/legal.js';
import { LEGAL_TITLES, metaForPath } from '../src/config/seo.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const dist = process.env.DIST || join(root, 'dist');

const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

function sectionsHtml(sections) {
  return sections
    .map((s) => {
      const body = s.body ? `<p>${esc(s.body)}</p>` : '';
      const list = s.list?.length ? `<ul>${s.list.map((item) => `<li>${esc(item)}</li>`).join('')}</ul>` : '';
      return `<section><h2>${esc(s.heading)}</h2>${body}${list}</section>`;
    })
    .join('\n');
}

// Swaps one attribute value in the tag that matches `pattern`; fails loudly if index.html lost the tag
function setAttr(html, pattern, value, label) {
  if (!pattern.test(html)) throw new Error(`static-routes: index.html has no ${label} tag`);
  return html.replace(pattern, `$1${esc(value)}$2`);
}

// Title, description, canonical, robots and the social tags for one path
function withMeta(html, path) {
  const meta = metaForPath(path);
  html = html.replace(/<title>[^<]*<\/title>/, `<title>${esc(meta.title)}</title>`);
  html = setAttr(html, /(<meta name="description" content=")[^"]*(")/, meta.description, 'description');
  html = setAttr(html, /(<meta name="robots" content=")[^"]*(")/, meta.robots, 'robots');
  html = setAttr(html, /(<link rel="canonical" href=")[^"]*(")/, meta.canonical, 'canonical');
  html = setAttr(html, /(<meta property="og:url" content=")[^"]*(")/, meta.canonical, 'og:url');
  html = setAttr(html, /(<meta property="og:title" content=")[^"]*(")/, meta.title, 'og:title');
  html = setAttr(html, /(<meta name="twitter:title" content=")[^"]*(")/, meta.title, 'twitter:title');
  return html;
}

const template = readFileSync(join(dist, 'index.html'), 'utf8');
let written = 0;

for (const [page, sections] of Object.entries(LEGAL_CONTENT)) {
  const title = LEGAL_TITLES[page] || 'Legal';
  const article = `<main class="static-legal" style="max-width:760px;margin:0 auto;padding:32px 20px;font-family:system-ui,sans-serif;line-height:1.6">
<p><a href="/">B0SS</a></p>
<h1>${esc(title)}</h1>
<p>Last updated: ${esc(LEGAL_UPDATED)}</p>
${sectionsHtml(sections)}
<p>Contact: <a href="mailto:${esc(CONTACT_EMAIL)}">${esc(CONTACT_EMAIL)}</a></p>
</main>`;

  const html = withMeta(template, `/legal/${page}`).replace('<div id="root"></div>', `<div id="root">${article}</div>`);
  if (!html.includes(article)) throw new Error(`static-routes: could not inject /legal/${page} (index.html changed?)`);

  // legal/privacy.html (not legal/privacy/index.html): GitHub Pages serves
  // /legal/privacy from it with 200 directly; a folder would 301 to a trailing slash.
  const out = join(dist, 'legal', `${page}.html`);
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, html);
  written += 1;
}

// Every fixed app route gets a copy of the app shell too, so a direct visit or a
// reload answers 200 instead of 404 (a 404 document also shows up as a console
// error). Only routes with an id in them (/chat/:id) still fall back to 404.html.
const APP_ROUTES = [
  'login', 'signup', 'call', 'goals', 'feed', 'armory', 'library', 'war-room', 'usage', 'admin', 'settings',
  ...['general', 'connectors', 'wallet', 'armory', 'permissions', 'data', 'voice', 'help', 'legal'].map((s) => `settings/${s}`),
];
const appHtml = {};
for (const route of APP_ROUTES) {
  appHtml[route] = withMeta(template, `/${route}`);
  const out = join(dist, `${route}.html`);
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, appHtml[route]);
}

// A route that is also a folder (/settings next to settings/wallet.html): if Pages
// redirects /settings to /settings/, that must land on the app too.
for (const route of APP_ROUTES) {
  if (existsSync(join(dist, route)) && !existsSync(join(dist, route, 'index.html'))) writeFileSync(join(dist, route, 'index.html'), appHtml[route]);
}

console.log(`static-routes: wrote ${written} legal pages + ${APP_ROUTES.length} app routes`);
