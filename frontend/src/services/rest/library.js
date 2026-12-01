export function createLibraryApi(http) {
  return {
    list: ({ query, cursor, limit } = {}) => http.get('/files', { query: { q: query, cursor, limit } }),
    upload(file, { onProgress, signal } = {}) {
      const form = new FormData();
      form.append('file', file);
      return http.upload('/files', form, { onProgress, signal });
    },
    remove: (fileId) => http.delete(`/files/${fileId}`),
    // Short-lived signed URL for files B0SS made or you uploaded -> { url, expiresAt }
    getDownloadUrl: (fileId) => http.get(`/files/${fileId}/download`),
  };
}
