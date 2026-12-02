// Feed: publicly disclosed bugs B0SS found (credited to B0SS, never the user).
export function createFeedApi(http) {
  return {
    // -> { items, nextCursor, mine: [...your disclosed reports with optedOut], awaitingDisclosure }
    list: ({ cursor, limit } = {}) => http.get('/feed', { query: { before: cursor, limit } }),
    setOptOut: (itemId, optedOut) => http.patch(`/feed/${itemId}`, { optedOut }),
    // Bugcrowd has no disclosure field in its API: verify the public disclosure link instead.
    verifyBugcrowd: (submissionId, url) => http.post(`/platform/submissions/${submissionId}/disclosure`, { url }),
    adminList: () => http.get('/admin/feed'),
    adminSetHidden: (itemId, hidden) => http.patch(`/admin/feed/${itemId}`, { hidden }),
  };
}
