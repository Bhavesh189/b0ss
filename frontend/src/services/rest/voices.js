// Assistant voices and text-to-speech. Contract: docs/API_CONTRACT.md#voices-and-tts
export function createVoicesApi(http) {
  return {
    // -> { items: Voice[], ttsAvailable }
    list: () => http.get('/voices'),
    // -> Blob (audio/mpeg); 503 tts_unavailable when no provider is configured
    speak: ({ voiceId, text, signal }) => http.blob('/tts', { voiceId, text }, { signal, accept: 'audio/mpeg' }),
    // This browser's speechSynthesis voices, so B0SS can suggest real ones -> { ok, count }
    reportDevice: ({ deviceId, label, voices }) => http.put('/voice/device-voices', { deviceId, label, voices }),
  };
}
