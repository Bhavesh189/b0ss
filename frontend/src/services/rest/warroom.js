// War Room: attack graph, bug chains, recon maps and hunt timelines.
export function createWarRoomApi(http) {
  return {
    // -> { targets, nodes, edges, chains }
    graph: ({ target } = {}) => http.get('/warroom', { query: { target } }),
    timeline: async (chatId) => (await http.get(`/warroom/timeline/${chatId}`)).items,
    // Supervisor/plan panel for one hunt (queue, workers, verdicts,
    // stall ladder, budget pacing, completion checklist, role spend)
    plan: (chatId) => http.get(`/warroom/plan/${chatId}`),
    setChainStatus: (chainId, status) => http.patch(`/warroom/chains/${chainId}`, { status }),
    removeNode: (nodeId) => http.delete(`/warroom/nodes/${nodeId}`),
  };
}
