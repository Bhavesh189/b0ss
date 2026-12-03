/*
  B0SS calling the user: incoming calls and Web Push (see backend services/ringing.js).
    GET  /rings                      -> { items: [ring], push: { publicKey|null } }
    POST /rings/:id/answer           -> ring (409 call_over if it already ended)
    POST /rings/:id/decline {replied} -> ring (note + update left in the hunt)
    POST /push/subscribe | /push/unsubscribe
*/
export function createRingsApi(http) {
  return {
    list: () => http.get('/rings'),
    answer: (ringId) => http.post(`/rings/${ringId}/answer`, {}),
    decline: (ringId, { replied = false } = {}) => http.post(`/rings/${ringId}/decline`, replied ? { replied: true } : {}),
    subscribePush: (subscription) => http.post('/push/subscribe', subscription),
    unsubscribePush: (endpoint) => http.post('/push/unsubscribe', { endpoint }),
  };
}
