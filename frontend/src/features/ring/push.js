/*
  Web Push for incoming calls when no B0SS tab is open.

  Where it works (as of 2026): Chrome / Edge / Firefox on desktop and Android
  (the browser must be running in the background), Safari on macOS 16+.
  iPhone/iPad: only when B0SS is added to the Home Screen (iOS 16.4+), never
  in a normal Safari tab. The server also needs VAPID keys (GET /rings tells
  us its public key; null = push is off on this server).
*/
import { api } from '../../services';

export function pushSupport(win = globalThis) {
  const nav = win.navigator;
  if (!nav?.serviceWorker || !win.PushManager || !win.Notification) return 'unsupported';
  return win.Notification.permission; // 'default' | 'granted' | 'denied'
}

function keyBytes(base64url) {
  const pad = '='.repeat((4 - (base64url.length % 4)) % 4);
  const raw = atob((base64url + pad).replace(/-/g, '+').replace(/_/g, '/'));
  return Uint8Array.from(raw, (c) => c.charCodeAt(0));
}

/** Asks permission (must run from a click) and subscribes this browser. */
export async function enablePush(publicKey) {
  if (!publicKey) throw new Error('push_off');
  const permission = await Notification.requestPermission();
  if (permission !== 'granted') throw new Error('push_denied');
  const reg = await navigator.serviceWorker.register('/sw.js', { scope: '/' });
  await navigator.serviceWorker.ready;
  const existing = await reg.pushManager.getSubscription();
  const sub = existing ?? (await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: keyBytes(publicKey) }));
  await api.rings.subscribePush(sub.toJSON());
  return true;
}

export async function disablePush() {
  const reg = await navigator.serviceWorker?.getRegistration('/');
  const sub = await reg?.pushManager.getSubscription();
  if (!sub) return;
  await api.rings.unsubscribePush(sub.endpoint).catch(() => {});
  await sub.unsubscribe().catch(() => {});
}

export async function isPushOn() {
  try {
    const reg = await navigator.serviceWorker?.getRegistration('/');
    return Boolean(await reg?.pushManager.getSubscription());
  } catch {
    return false;
  }
}
