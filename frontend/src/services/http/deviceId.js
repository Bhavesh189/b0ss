/*
  The id behind "one guest per device".

  Made once per browser (128 random bits) and kept in localStorage; the server
  stores only a hash of it and always returns the same guest account for it.

  Honest limit: on the web a "device" is really this browser's storage. Clearing
  site data, private windows or another browser make a new id, so a new guest.
  Real hardware binding isn't possible from a website (and would be tracking).
*/

const DEVICE_KEY = 'b0ss.deviceId';

function makeId() {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

export function getDeviceId() {
  try {
    const saved = localStorage.getItem(DEVICE_KEY);
    if (saved && /^[a-f0-9]{32}$/.test(saved)) return saved;
    const fresh = makeId();
    localStorage.setItem(DEVICE_KEY, fresh);
    return fresh;
  } catch {
    // Storage blocked (strict private mode): still works, just not remembered
    return makeId();
  }
}
