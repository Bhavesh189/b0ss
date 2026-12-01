// What B0SS is allowed to do on your behalf, and the grants you've given
export function createPermissionsApi(http) {
  return {
    get: () => http.get('/permissions'),
    update: (changes) => http.patch('/permissions', changes),
    revokeGrant: (grantId) => http.delete(`/permissions/grants/${grantId}`),
  };
}
