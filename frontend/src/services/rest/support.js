// Feedback and issue reports from Help & Support and the account menu
export function createSupportApi(http) {
  return {
    sendFeedback: ({ message, rating }) => http.post('/support/feedback', { message, rating }),
    reportIssue: ({ title, description, includeDiagnostics, diagnostics }) =>
      http.post('/support/issues', { title, description, includeDiagnostics, diagnostics }),
  };
}
