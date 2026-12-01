export function createGoalsApi(http) {
  return {
    list: async () => (await http.get('/goals')).items,
    create: (goal) => http.post('/goals', goal),
    update: (goalId, changes) => http.patch(`/goals/${goalId}`, changes),
    remove: (goalId) => http.delete(`/goals/${goalId}`),
  };
}
