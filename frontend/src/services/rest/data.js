// Data controls: export, import memory, and reset everything
export function createDataApi(http) {
  return {
    // -> { exportId, status, downloadUrl? } ; the file is ready when downloadUrl is set
    requestExport: () => http.post('/data/export'),
    getExport: (exportId) => http.get(`/data/export/${exportId}`),
    importMemory(file) {
      const form = new FormData();
      form.append('file', file);
      return http.upload('/data/import', form);
    },
    // The server requires the exact confirmation phrase
    reset: (confirmation) => http.post('/data/reset', { confirmation }),
  };
}
