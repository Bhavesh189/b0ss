/**
 * Cron cycle 2026-12-19 (backend): POST /push/subscribe accepted ANY
 * https URL as a Web Push endpoint, and pushToUser later POSTed a
 * VAPID-signed payload to it — a signed-in user could point the server
 * at an arbitrary https host (an internal service on 443, a third
 * party) and have B0SS send requests there whenever a call rang.
 * Endpoints are now limited to the real browser push services, with no
 * embedded credentials and no non-standard port, checked both when the
 * subscription is saved and again before sending (rows stored before
 * this guard must not be POSTed to either).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { isAllowedPushEndpoint } from '../src/lib/pushEndpoint.js';

test('real browser push services are allowed', () => {
  for (const url of [
    'https://fcm.googleapis.com/fcm/send/abc123',
    'https://updates.push.services.mozilla.com/wpush/v2/gAAAAA',
    'https://web.push.apple.com/QH123',
    'https://wns2-bl2p.notify.windows.com/w/?token=abc',
    'https://fcm.googleapis.com:443/fcm/send/abc123',
  ]) assert.equal(isAllowedPushEndpoint(url), true, url);
});

test('arbitrary hosts are refused, however they are dressed up', () => {
  for (const url of [
    'https://example.com/hook',
    'https://169.254.169.254/latest/meta-data/',
    'https://localhost/admin',
    'https://fcm.googleapis.com.evil.com/fcm/send/x',
    'https://evil-fcm.googleapis.com/fcm/send/x',
    'https://notify.windows.com.evil.com/w/',
    'https://user:pass@fcm.googleapis.com/fcm/send/x',
    'https://fcm.googleapis.com:8443/fcm/send/x',
    'http://fcm.googleapis.com/fcm/send/x',
    'https://fcm.googleapis.com@evil.com/fcm/send/x',
    'not a url',
    '',
    null,
    undefined,
    42,
  ]) assert.equal(isAllowedPushEndpoint(url), false, String(url));
});
