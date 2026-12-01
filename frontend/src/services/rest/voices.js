// Assistant voices and text-to-speech. Contract: docs/API_CONTRACT.md#voices-and-tts
export function createVoicesApi(http) {
  return {
    // -> { items: Voice[], ttsAvailable }
    list: () => http.get('/voices'),
    // -> Blob (audio/mpeg); 503 tts_unavailable when no provider is configured
    speak: ({ voiceId, text, signal }) => http.blob('/tts', { voiceId, text }, { signal, accept: 'audio/mpeg' }),
  };
}
