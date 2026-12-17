/*
  Connectors: third-party services B0SS can use for you (Gmail, GitHub, ...).
  OAuth connectors return an authUrl to open; token-based bug bounty
  platforms are linked through Armory instead.
*/
export function createConnectorsApi(http) {
  return {
    list: async () => (await http.get('/connectors')).items,
    // -> { authUrl } to redirect to, or a Connector when no OAuth step is needed
    connect: (connectorId, { redirectUri } = {}) => http.post(`/connectors/${connectorId}/connect`, { redirectUri }),
    disconnect: (connectorId) => http.delete(`/connectors/${connectorId}`),
    // After OAuth consent the token is parked server-side; confirming from
    // this authenticated session is what stores it (login-CSRF guard).
    confirm: (connectorId, pending) => http.post(`/connectors/${connectorId}/confirm`, { pending }),
  };
}
