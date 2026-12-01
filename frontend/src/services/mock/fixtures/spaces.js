// Sample spaces, only loaded when VITE_MOCK_SEED=true
import { daysAgo } from '../utils';

export function createSpaces() {
  return [
    { id: 'space_1', name: 'Payout tracker', description: 'Bounties earned per program, per month.', accent: '#c6ff3d', url: null, createdAt: daysAgo(5) },
    { id: 'space_2', name: 'Recon board', description: 'Targets, live hosts and what is left to test.', accent: '#38bdf8', url: null, createdAt: daysAgo(9) },
  ];
}
