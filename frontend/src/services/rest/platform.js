// Reports B0SS drafted or filed on HackerOne / Bugcrowd (sending always goes through an approval card)
export function createPlatformApi(http) {
  return {
    list: () => http.get('/platform/reports'),
    get: (reportId) => http.get(`/platform/reports/${reportId}`),
    refresh: (reportId) => http.post(`/platform/reports/${reportId}/refresh`, {}),
    update: (reportId, changes) => http.patch(`/platform/reports/${reportId}`, changes),
  };
}
