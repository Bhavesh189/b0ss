/*
  Armory: linked bug bounty platforms (HackerOne, Bugcrowd, ...).
  Contract: docs/API_CONTRACT.md#armory

  Credentials are sent once, in the body of `connect`, and never come back:
  the server encrypts them at rest and only ever returns status metadata.
*/
export function createArmoryApi(http) {
  return {
    listPlatforms: async () => (await http.get('/armory/platforms')).items,
    connect: (platformId, credentials) => http.post(`/armory/platforms/${platformId}/connect`, { credentials }),
    // Re-checks the stored token against the platform -> Platform
    test: (platformId) => http.post(`/armory/platforms/${platformId}/test`),
    disconnect: (platformId) => http.delete(`/armory/platforms/${platformId}`),
    // Optional username + password: write-only, never read back
    saveLogin: (platformId, { username, password }) => http.put(`/armory/platforms/${platformId}/login`, { username, password }),
    deleteLogin: (platformId) => http.delete(`/armory/platforms/${platformId}/login`),
    listPrograms: ({ platform, cursor, limit } = {}) => http.get('/armory/programs', { query: { platform, cursor, limit } }),
    getProgram: (programId) => http.get(`/armory/programs/${programId}`),
    listReports: ({ platform, cursor, limit } = {}) => http.get('/armory/reports', { query: { platform, cursor, limit } }),
    getReport: (reportId) => http.get(`/armory/reports/${reportId}`),
  };
}
