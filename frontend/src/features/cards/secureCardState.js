/*
  Pure view builder for the Connect / Secure Vault cards. The card payload
  arrives over the event stream and the approvals list, so it can be
  partial or from an older build — and these cards sit in the chat thread
  and on the call screen, where a crash takes the conversation with it.
  Junk must never reach React as a child, an id must never reach an
  /approvals/:id or /vault/requests/:id route as a path, and a junk
  status must never hide a pending card as already answered. Caps match
  the backend write limits (label 200, description 400, fields 10x50,
  allowedHosts 20x253); a card with no usable fields keeps the old
  single "value" field.
*/

import { capText } from '../../utils/format.js';

const obj = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : null);
const list = (v) => (Array.isArray(v) ? v : []);

// Backend ids are prefixed URL-safe tokens (apr_…, vlt_…).
const SAFE_ID = /^[A-Za-z0-9_-]{1,80}$/;
// Platform ids are plain lowercase tokens (bugcrowd, hackerone, …).
const SAFE_PLATFORM = /^[a-z][a-z0-9_-]{0,40}$/;
// Exact hosts, optionally wildcarded — never a URL or free text, so the
// "only for …" line cannot claim a wider scope than the vault enforces.
const SAFE_HOST = /^(\*\.)?[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/;
const STATUSES = new Set(['pending', 'approved', 'denied', 'superseded']);
// Field names become keys of the values object sent to the vault.
const RESERVED_FIELDS = new Set(['__proto__', 'constructor', 'prototype']);

const safeId = (v) => (typeof v === 'string' && SAFE_ID.test(v) ? v : '');
const text = (v, max) => capText(typeof v === 'string' ? v.trim() : '', max);

function vaultFields(value) {
  const seen = new Set();
  const fields = [];
  for (const entry of list(value)) {
    const field = text(entry, 50);
    if (!field || RESERVED_FIELDS.has(field) || seen.has(field)) continue;
    seen.add(field);
    fields.push(field);
    if (fields.length === 10) break;
  }
  return fields.length ? fields : ['value'];
}

function vaultHosts(value) {
  const seen = new Set();
  const hosts = [];
  for (const entry of list(value)) {
    const host = text(entry, 253).toLowerCase();
    if (!SAFE_HOST.test(host) || seen.has(host)) continue;
    seen.add(host);
    hosts.push(host);
    if (hosts.length === 20) break;
  }
  return hosts;
}

/** The renderable card, or null when there is no card to draw. */
export function secureCardView(card) {
  const row = obj(card);
  if (!row || (row.kind !== 'connect' && row.kind !== 'vault')) return null;
  const base = {
    kind: row.kind,
    // Thread rows carry the approval id as `id`, call cards as `approvalId`.
    approvalId: safeId(row.approvalId) || safeId(row.id),
    title: text(row.title, 300),
    status: STATUSES.has(row.status) ? row.status : 'pending',
  };
  if (row.kind === 'connect') {
    const platform = typeof row.platform === 'string' && SAFE_PLATFORM.test(row.platform) ? row.platform : '';
    return {
      ...base,
      platform,
      platformName: text(row.platformName, 60),
      name: text(row.platformName, 60) || platform || 'the platform',
      description: text(row.description, 400),
    };
  }
  return {
    ...base,
    vaultId: safeId(row.vaultId),
    label: text(row.title, 300).replace(/^Secret needed:\s*/i, '').slice(0, 200),
    fields: vaultFields(row.fields),
    allowedHosts: vaultHosts(row.allowedHosts),
  };
}

/** The platform definition for a connect card, from a junk-safe catalog. */
export function findPlatformDef(platforms, platformId) {
  if (typeof platformId !== 'string' || !platformId) return null;
  return list(platforms).find((item) => obj(item)?.id === platformId) ?? null;
}

export function vaultFieldLabel(field) {
  if (typeof field !== 'string') return '';
  return field.replace(/([a-z])([A-Z])/g, '$1 $2').replace(/[_-]/g, ' ').replace(/^\w/, (c) => c.toUpperCase());
}

/** Login-ish fields stay readable; everything else is masked. */
export function vaultFieldType(field) {
  return typeof field === 'string' && /user|email|name|login/i.test(field) ? 'text' : 'password';
}

/** The fulfil payload: exactly the card's fields, values as strings. */
export function vaultValues(fields, values) {
  const held = obj(values) ?? {};
  return Object.fromEntries(list(fields).filter((f) => typeof f === 'string' && f).map((field) => [field, String(held[field] ?? '')]));
}
