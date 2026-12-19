/*
  seo.js — titles, descriptions and robots rules for every route.

  Used in two places:
    - the app (src/components/RouteMeta.jsx) updates <head> on each route change,
    - scripts/static-routes.mjs writes the same values into the static HTML
      copies of each route, so crawlers see them without running JavaScript.

  Rule of thumb: only the home page and the legal pages are public. Everything
  behind a login (chat, goals, armory, wallet, admin, …) is private and gets
  `noindex, nofollow`. Plain JS with no Vite-only features, so node can import it.
*/
import { LEGAL_PAGES } from './app.js';

export const SITE_URL = 'https://hackwithai.xyz';
export const SITE_NAME = 'B0SS';

export const ROBOTS_PUBLIC = 'index, follow';
export const ROBOTS_PRIVATE = 'noindex, nofollow';

export const DEFAULT_META = Object.freeze({
  title: 'B0SS — Autonomous AI bug bounty agent | HackWithAI',
  description:
    'B0SS is an autonomous AI bug bounty agent by HackWithAI: recon, in-scope testing, proof and a ready-to-submit report. Scope-only, authorised testing.',
});

// Page titles for the legal pages (the static HTML uses these too)
export const LEGAL_TITLES = Object.freeze(Object.assign(Object.create(null), {
  privacy: 'Privacy Policy',
  terms: 'Terms of Service',
  supplemental: 'Supplemental Terms',
  'acceptable-use': 'Acceptable Use Policy',
}));

const LEGAL_DESCRIPTIONS = Object.freeze(Object.assign(Object.create(null), {
  privacy: 'What data B0SS collects, why, how long it is kept and your rights under India’s DPDP Act.',
  terms: 'The terms for using B0SS, the autonomous AI bug bounty agent by HackWithAI.',
  supplemental: 'Extra terms for B0SS payments, credits, AI providers and hosting.',
  'acceptable-use': 'B0SS only tests targets you are authorised to test. What is and is not allowed.',
}));

// Public, indexable pages: exactly what goes in sitemap.xml
export const PUBLIC_PATHS = Object.freeze(['/', ...LEGAL_PAGES.map((page) => `/legal/${page}`)]);

/*
  Private app routes (path prefixes). They also become Disallow lines in
  robots.txt. /login and /signup are deliberately NOT here: signed-out visitors
  to "/" are redirected to /login, so a noindex there would hide the home page.
*/
export const PRIVATE_PREFIXES = Object.freeze([
  '/chat', '/call', '/goals', '/feed', '/armory', '/library', '/war-room', '/spaces', '/usage', '/admin', '/settings',
]);

// Short titles for private screens (only shown in the browser tab)
const PRIVATE_TITLES = Object.freeze(Object.assign(Object.create(null), {
  '/chat': 'Hunt', '/call': 'Call', '/goals': 'Goals', '/feed': 'Feed', '/armory': 'Armory', '/library': 'Library',
  '/war-room': 'War Room', '/spaces': 'War Room', '/usage': 'Usage', '/admin': 'Admin', '/settings': 'Settings',
}));

const titled = (name) => `${name} · ${SITE_NAME}`;

export function isPrivatePath(pathname) {
  return PRIVATE_PREFIXES.some((prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`));
}

/**
 * Head values for one path: { title, description, canonical, robots }.
 * Unknown paths fall back to the default title and are treated as private,
 * so a typo URL never ends up in search results.
 */
export function metaForPath(pathname = '/') {
  const path = pathname.length > 1 ? pathname.replace(/\/+$/, '') : '/';
  const canonical = `${SITE_URL}${path === '/' ? '/' : path}`;

  if (path === '/') return { ...DEFAULT_META, canonical, robots: ROBOTS_PUBLIC };

  const legal = path.match(/^\/legal\/([^/]+)$/)?.[1];
  if (legal && LEGAL_TITLES[legal]) {
    return { title: titled(LEGAL_TITLES[legal]), description: LEGAL_DESCRIPTIONS[legal], canonical, robots: ROBOTS_PUBLIC };
  }

  if (path === '/login') return { title: titled('Log in'), description: DEFAULT_META.description, canonical, robots: ROBOTS_PUBLIC };
  if (path === '/signup') return { title: titled('Create your account'), description: DEFAULT_META.description, canonical, robots: ROBOTS_PUBLIC };

  const prefix = PRIVATE_PREFIXES.find((p) => path === p || path.startsWith(`${p}/`));
  return {
    title: prefix ? titled(PRIVATE_TITLES[prefix]) : DEFAULT_META.title,
    description: DEFAULT_META.description,
    // Private screens canonicalise to just the site — never a /chat/<id>
    // link in the page head (Bhavesh, 2026-12-17).
    canonical: `${SITE_URL}/`,
    robots: ROBOTS_PRIVATE,
  };
}
