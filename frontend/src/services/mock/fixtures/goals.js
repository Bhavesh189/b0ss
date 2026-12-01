// Sample goals, only loaded when VITE_MOCK_SEED=true
import { daysAgo, daysFromNow } from '../utils';

export function createGoals() {
  return [
    { id: 'goal_1', title: 'Land 5 valid reports this month', status: 'on-track', progress: 60, nextStep: 'Retest the IDOR fix on staging', dueDate: daysFromNow(14), createdAt: daysAgo(16) },
    { id: 'goal_2', title: 'Reach 1,000 HackerOne reputation', status: 'needs-attention', progress: 35, nextStep: 'Pick two new public programs', dueDate: daysFromNow(60), createdAt: daysAgo(20) },
    { id: 'goal_3', title: 'Automate subdomain monitoring', status: 'on-track', progress: 80, nextStep: 'Add Slack alerts for new hosts', dueDate: daysFromNow(7), createdAt: daysAgo(30) },
  ];
}
