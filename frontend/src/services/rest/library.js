export function createLibraryApi(http) {
  return {
    list: ({ query, cursor, limit, chatId, category } = {}) => http.get('/files', { query: { q: query, cursor, limit, chatId, category } }),
    // Text preview (.md/.txt/.log/.json/.csv) -> { text, truncated }
    preview: (fileId) => http.get(`/files/${fileId}/preview`),
    upload(file, { onProgress, signal } = {}) {
      const form = new FormData();
      form.append('file', file);
      return http.upload('/files', form, { onProgress, signal });
    },
    remove: (fileId) => http.delete(`/files/${fileId}`),
    // Short-lived signed URL for files B0SS made or you uploaded -> { url, expiresAt }
    getDownloadUrl: (fileId) => http.get(`/files/${fileId}/download`),

    // "All files": the agent's whole workspace on the server (read-only).
    // -> { path, breadcrumbs: [{ name, path }], items: [{ name, label?, path, type: 'dir'|'file', size, updatedAt, kind?, previewable? }], total, nextCursor }
    listWorkspace: ({ path, cursor, limit } = {}) => http.get('/workspace/files', { query: { path: path || undefined, cursor, limit } }),
    // -> { url, expiresAt } (short-lived signed link)
    getWorkspaceDownloadUrl: (path) => http.get('/workspace/download', { query: { path } }),
    // -> { text, truncated }
    previewWorkspace: (path) => http.get('/workspace/preview', { query: { path } }),
    // The in-chat file viewer: raw bytes of one workspace file -> Blob
    // (`limit` = first N bytes only, for big text files)
    getWorkspaceContent: (path, { limit, signal } = {}) => http.download('/workspace/content', { query: { path, limit }, signal }),
    // Cycle 21 report language: status (available + active + stale) and
    // triggering a translation for one of YOUR reports.
    reportLanguage: (path) => http.get('/workspace/report-language', { query: { path } }),
    setReportLanguage: (path, language) => http.post('/workspace/report-language', { path, language }),
  };
}
