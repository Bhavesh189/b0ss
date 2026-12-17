/*
  avatarImageStore.js (Cycle 22)
  ---------------------------------------------------------------------------
  The per-user B0SS avatar image, shared by every surface (chat dock,
  side panel/sheet, call screen large, Settings preview). State comes
  from GET /avatar; `avatar_changed` live events keep other devices in
  sync. Image bytes are owner-only, fetched as blobs and shown via
  object URLs keyed by content hash, so a pick swaps the picture
  everywhere at once and caches never serve the old one.

  No custom avatar (or any fetch failure, e.g. standby/mock adapters)
  reads as the default hooded grey bot — never a broken image.
*/
import { useSyncExternalStore } from 'react';
import { api } from '../../services';
import { onLiveEvent } from '../../services/liveSync';
import { avatarDisplay, latestOptions } from './avatarChangeLogic';

let state = { view: null, activeUrl: null, optionUrls: {}, loading: false };
const listeners = new Set();
const objectUrls = new Map(); // imageUrl -> object URL

function emit(next) {
  state = { ...state, ...next };
  listeners.forEach((listener) => listener());
}

async function blobUrl(imageUrl) {
  if (!imageUrl) return null;
  if (objectUrls.has(imageUrl)) return objectUrls.get(imageUrl);
  try {
    const blob = await api.avatar.imageBlob(imageUrl);
    const url = URL.createObjectURL(blob);
    objectUrls.set(imageUrl, url);
    return url;
  } catch {
    return null;
  }
}

async function applyView(view) {
  const display = avatarDisplay(view);
  const activeUrl = display.kind === 'custom' ? await blobUrl(display.imageUrl) : null;
  const optionUrls = {};
  for (const option of latestOptions(view)) {
    optionUrls[option.id] = await blobUrl(option.imageUrl);
  }
  // Revoke object URLs for images no longer shown.
  const keep = new Set([display.imageUrl, ...latestOptions(view).map((o) => o.imageUrl)]);
  for (const [imageUrl, url] of objectUrls) {
    if (!keep.has(imageUrl)) {
      URL.revokeObjectURL(url);
      objectUrls.delete(imageUrl);
    }
  }
  emit({ view, activeUrl, optionUrls, loading: false });
}

let started = false;
export function ensureAvatarImageLoaded() {
  if (started) return;
  started = true;
  refreshAvatarImage();
  onLiveEvent((event) => {
    if (event.type === 'avatar_changed' && event.avatar) applyView(event.avatar);
    else if (event.type === 'resync') refreshAvatarImage();
  });
}

export async function refreshAvatarImage() {
  emit({ loading: true });
  try {
    await applyView(await api.avatar.get());
  } catch {
    emit({ view: null, activeUrl: null, optionUrls: {}, loading: false });
  }
}

export async function pickAvatarOption(optionId) {
  const result = await api.avatar.pick(optionId);
  if (result?.state) await applyView(result.state);
  return result;
}

export async function resetAvatarImage() {
  const result = await api.avatar.reset();
  if (result?.state) await applyView(result.state);
  return result;
}

export async function uploadAvatarOptions(file, description) {
  const result = await api.avatar.optionsFromUpload(file, description);
  if (result?.state) await applyView(result.state);
  return result;
}

export async function describeAvatarOptions(description) {
  const result = await api.avatar.optionsFromDescription(description);
  if (result?.state) await applyView(result.state);
  return result;
}

const subscribe = (listener) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};

/** { view, activeUrl, optionUrls, loading } — activeUrl null = default bot. */
export function useB0ssAvatar() {
  ensureAvatarImageLoaded();
  return useSyncExternalStore(subscribe, () => state, () => state);
}
