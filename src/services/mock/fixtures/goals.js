import { daysAgo, daysFromNow } from '../utils';

export function createGoals() {
  return [
    { id: 'goal_1', title: 'Launch portfolio v2', status: 'on-track', progress: 62, nextStep: 'Finish project case studies', dueDate: daysFromNow(14), createdAt: daysAgo(30) },
    { id: 'goal_2', title: 'Run a 10K', status: 'needs-attention', progress: 35, nextStep: 'Two easy runs this week', dueDate: daysFromNow(50), createdAt: daysAgo(20) },
    { id: 'goal_3', title: 'Read 12 books this year', status: 'on-track', progress: 83, nextStep: 'Start book #11', dueDate: daysFromNow(30), createdAt: daysAgo(300) },
  ];
}
