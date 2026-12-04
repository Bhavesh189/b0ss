/*
  Ringtone + vibration for the incoming-call screen.

  The tone is synthesised with Web Audio (no audio file to download). Browsers
  only allow sound after the user has interacted with the page (autoplay
  policy): if the AudioContext stays suspended, the call rings visually only
  (plus vibration on Android; iPhone Safari has no vibration API).
*/
let ctx = null;

/** Unlocks audio on the first tap/key anywhere, so a later ring can be heard. */
export function primeRingtone() {
  if (typeof window === 'undefined') return () => {};
  const unlock = () => {
    try {
      ctx = ctx ?? new (window.AudioContext || window.webkitAudioContext)();
      if (ctx.state === 'suspended') ctx.resume().catch(() => {});
    } catch {
      /* no Web Audio */
    }
  };
  window.addEventListener('pointerdown', unlock, { once: true, capture: true });
  window.addEventListener('keydown', unlock, { once: true, capture: true });
  return () => {
    window.removeEventListener('pointerdown', unlock, true);
    window.removeEventListener('keydown', unlock, true);
  };
}

/** Starts ringing; returns stop(). `{ sound }` false = vibration only. */
export function startRingtone({ sound = true } = {}) {
  let stopped = false;
  let timer = null;
  const canVibrate = typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function';

  const ringOnce = () => {
    if (stopped) return;
    if (canVibrate) navigator.vibrate([400, 200, 400]);
    if (sound && ctx && ctx.state === 'running') {
      // Two soft tones, twice (a familiar "ring-ring")
      const t0 = ctx.currentTime;
      const gain = ctx.createGain();
      gain.gain.value = 0;
      gain.connect(ctx.destination);
      for (const [start, freq] of [[0, 440], [0, 480], [0.5, 440], [0.5, 480]]) {
        const osc = ctx.createOscillator();
        osc.frequency.value = freq;
        osc.connect(gain);
        osc.start(t0 + start);
        osc.stop(t0 + start + 0.4);
      }
      gain.gain.setValueAtTime(0, t0);
      gain.gain.linearRampToValueAtTime(0.08, t0 + 0.03);
      gain.gain.setValueAtTime(0.08, t0 + 0.37);
      gain.gain.linearRampToValueAtTime(0, t0 + 0.4);
      gain.gain.setValueAtTime(0, t0 + 0.5);
      gain.gain.linearRampToValueAtTime(0.08, t0 + 0.53);
      gain.gain.setValueAtTime(0.08, t0 + 0.87);
      gain.gain.linearRampToValueAtTime(0, t0 + 0.9);
      // The oscillators stop by 0.9 s, but the gain node stays attached to
      // the context forever unless it is disconnected: one node per ring
      // (plus 4 oscillators) for the whole life of the page.
      setTimeout(() => {
        try {
          gain.disconnect();
        } catch {
          /* already gone */
        }
      }, 1200);
    }
    timer = setTimeout(ringOnce, 3000);
  };
  ringOnce();
  return () => {
    stopped = true;
    clearTimeout(timer);
    if (canVibrate) navigator.vibrate(0);
  };
}

export const ringtoneAudible = () => Boolean(ctx && ctx.state === 'running');
