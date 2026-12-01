/*
  Wallet: credit balance, top-ups and history. Top-up only (no withdrawals).
  The payment itself happens on the gateway's checkout; the balance changes
  only after the server confirms the payment (gateway webhook).
*/
export function createWalletApi(http) {
  return {
    get: () => http.get('/wallet'),
    // { packId } or { amount } (minor units) -> { topupId, provider, checkoutUrl } ; 503 payments_unavailable when no gateway is configured
    createTopup: ({ packId, amount }) => http.post('/wallet/topups', { packId, amount }),
    listTransactions: ({ cursor, limit } = {}) => http.get('/wallet/transactions', { query: { cursor, limit } }),
  };
}
