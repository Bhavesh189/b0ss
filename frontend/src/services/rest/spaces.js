export function createSpacesApi(http) {
  return {
    list: async () => (await http.get('/spaces')).items,
    create: (space) => http.post('/spaces', space),
  };
}
