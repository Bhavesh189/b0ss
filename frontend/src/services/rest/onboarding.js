// Onboarding: the first-run "Get set up" checklist.
export function createOnboardingApi(http) {
  return {
    // -> { dismissed, steps: [{ id, done }], doneCount, total }
    get: () => http.get('/onboarding'),
    // -> the same state, with the new dismissed value
    dismiss: (dismissed) => http.post('/onboarding/dismiss', { dismissed }),
  };
}
