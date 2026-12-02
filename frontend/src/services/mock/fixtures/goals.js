// Sample goals, only loaded when VITE_MOCK_SEED=true (dev only)
import { daysAgo, daysFromNow } from '../utils';

export function createGoals() {
  return [
    { id: 'goal_1', title: 'Test the auth flow on staging', target: 'staging.example.com', reason: 'Login responses carry a debug header', status: 'open', progress: 0, nextStep: 'Replay login with the debug header', runAt: daysFromNow(1), createdBy: { kind: 'agent', label: 'B0SS' }, createdAt: daysAgo(1), updatedAt: daysAgo(1) },
    { id: 'goal_2', title: 'Check the old v1 API for IDOR', target: 'api.example.com', status: 'in_progress', progress: 40, nextStep: 'Compare v1 and v2 invoice endpoints', createdBy: { kind: 'subagent', label: 'Subdomain sweep' }, chatId: null, createdAt: daysAgo(2), updatedAt: daysAgo(1) },
    { id: 'goal_3', title: 'Land 5 valid reports this month', status: 'paused', progress: 60, nextStep: '', createdBy: { kind: 'user', label: 'You' }, createdAt: daysAgo(10), updatedAt: daysAgo(3) },
  ];
}
