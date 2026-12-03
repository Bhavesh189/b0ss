/*
  Wallet: token balance, top-ups and history. Top-up only (no withdrawals).
  No payment gateway: a top-up is a UPI order (QR / UPI link with the exact
  amount). The user then submits the UPI transaction ID (UTR) and an admin
  approves it; only then does the balance change.
*/
export function createWalletApi(http) {
  return {
    get: () => http.get('/wallet'),
    // { packId, region } -> { topupId, orderRef, amount, tokens, upiId, upiLink, status:'awaiting_payment' }
    // 403 region_unavailable outside India, 403 test_mode in test mode, 503 payments_unavailable when off
    createTopup: ({ packId, region }) => http.post('/wallet/topups', { packId, region }),
    // -> { status:'pending_review', message } ; 409 duplicate_utr / already_submitted
    submitPayment: (topupId, { utr }) => http.post(`/wallet/topups/${topupId}/submit`, { utr }),
    getTopup: (topupId) => http.get(`/wallet/topups/${topupId}`),
    listTransactions: ({ cursor, limit } = {}) => http.get('/wallet/transactions', { query: { cursor, limit } }),
  };
}
