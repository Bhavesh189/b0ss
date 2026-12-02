// Goals: made by you, by B0SS, or by one of its sub-agents (goal.createdBy).
export function createGoalsApi(http) {
  return {
    list: async ({ status } = {}) => (await http.get('/goals', { query: { status } })).items,
    create: (goal) => http.post('/goals', goal),
    update: (goalId, changes) => http.patch(`/goals/${goalId}`, changes),
    pause: (goalId) => http.patch(`/goals/${goalId}`, { status: 'paused' }),
    resume: (goalId) => http.patch(`/goals/${goalId}`, { status: 'open' }),
    remove: (goalId) => http.delete(`/goals/${goalId}`),
  };
}
