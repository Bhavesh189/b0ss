// The signed-in user for the dev mock API. A real session gets this from GET /me.
export const user = {
  id: 'usr_local',
  name: '',
  email: '',
  avatarUrl: null,
};

// Used instead when VITE_MOCK_SEED=true
export const seededUser = {
  id: 'usr_local',
  name: 'Alex Rivera',
  email: 'alex@example.com',
  avatarUrl: null,
};
