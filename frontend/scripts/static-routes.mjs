/*
  static-routes.mjs — runs after `vite build`.

  GitHub Pages has no SPA routing: a direct visit to /legal/privacy used to be
  answered by 404.html (the app still loaded, but with HTTP status 404). Google's
  OAuth consent screen and search engines read that status, so every legal page
  gets its own dist/legal/<page>.html:
    - HTTP 200 on direct load (written as legal/<page>.html: no trailing-slash redirect),
    - the real policy text already in the HTML (readable with JavaScript off,
      and by crawlers), from the same source the app uses (src/content/legal.js),
    - its own <title>, description and canonical URL.
  The React app boots on top and replaces the static text with the normal page.
  Fixed app routes (/settings/wallet, /armory, …) get a plain copy of the shell.
*/
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CONTACT_EMAIL, LEGAL_CONTENT, LEGAL_UPDATED } from '../src/content/legal.js';

const SITE = 'https://hackwithai.xyz';
const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const dist = process.env.DIST || join(root, 'dist');

const TITLES = {
  privacy: 'B0SS Privacy Policy',
  terms: 'B0SS Terms of Service',
  supplemental: 'B0SS Supplemental Terms',
  'acceptable-use': 'Acceptable Use Policy',
};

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

const template = readFileSync(join(dist, 'index.html'), 'utf8');
let written = 0;

for (const [page, sections] of Object.entries(LEGAL_CONTENT)) {
  const title = TITLES[page] || 'B0SS legal';
  const url = `${SITE}/legal/${page}`;
  const first = sections.find((s) => s.body)?.body || title;
  const description = first.length > 155 ? `${first.slice(0, 152)}…` : first;
  const article = `<main class="static-legal" style="max-width:760px;margin:0 auto;padding:32px 20px;font-family:system-ui,sans-serif;line-height:1.6">
<p><a href="/">B0SS</a></p>
<h1>${esc(title)}</h1>
<p>Last updated: ${esc(LEGAL_UPDATED)}</p>
${sectionsHtml(sections)}
<p>Contact: <a href="mailto:${esc(CONTACT_EMAIL)}">${esc(CONTACT_EMAIL)}</a></p>
</main>`;

  let html = template
    .replace(/<title>[^<]*<\/title>/, `<title>${esc(title)} · B0SS</title>`)
    .replace(/(<meta name="description" content=")[^"]*(")/, `$1${esc(description)}$2`)
    .replace(/(<meta property="og:title" content=")[^"]*(")/, `$1${esc(title)}$2`)
    .replace(/(<meta property="og:url" content=")[^"]*(")/, `$1${url}$2`)
    .replace('<div id="root"></div>', `<div id="root">${article}</div>`);
  if (!html.includes('rel="canonical"')) html = html.replace('</head>', `  <link rel="canonical" href="${url}" />\n  </head>`);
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
for (const route of APP_ROUTES) {
  const out = join(dist, `${route}.html`);
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, template);
}

// A route that is also a folder (/settings next to settings/wallet.html): if Pages
// redirects /settings to /settings/, that must land on the app too.
for (const route of APP_ROUTES) {
  if (existsSync(join(dist, route)) && !existsSync(join(dist, route, 'index.html'))) writeFileSync(join(dist, route, 'index.html'), template);
}

console.log(`static-routes: wrote ${written} legal pages + ${APP_ROUTES.length} app routes`);
