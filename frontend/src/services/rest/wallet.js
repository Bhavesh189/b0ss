/*
  Wallet: credit balance, top-ups and history. Top-up only (no withdrawals).
  The payment itself happens on the gateway's checkout; the balance changes
  only after the server confirms the payment (gateway webhook).
*/
export function createWalletApi(http) {
  return {
    get: () => http.get('/wallet'),
    // { packId } -> Stripe: { topupId, provider:'stripe', checkoutUrl } | Razorpay: { topupId, provider:'razorpay', keyId, orderId, amount, currency }
    // 503 payments_unavailable when no provider is configured
    createTopup: ({ packId }) => http.post('/wallet/topups', { packId }),
    getTopup: (topupId) => http.get(`/wallet/topups/${topupId}`),
    listTransactions: ({ cursor, limit } = {}) => http.get('/wallet/transactions', { query: { cursor, limit } }),
  };
}
