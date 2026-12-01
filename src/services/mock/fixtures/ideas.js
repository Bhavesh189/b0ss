import { daysAgo } from '../utils';

export function createIdeas() {
  return [
    { id: 'idea_1', title: 'Weekly money check-in', description: 'A Sunday summary of what you spent and what is coming up.', category: 'Finance', createdAt: daysAgo(1) },
    { id: 'idea_2', title: 'Code review buddy', description: 'Paste a PR link and get a friendly review before your team sees it.', category: 'Work', createdAt: daysAgo(2) },
    { id: 'idea_3', title: 'Photo reel maker', description: 'Turn your best photos from this month into a short reel.', category: 'Creative', createdAt: daysAgo(3) },
    { id: 'idea_4', title: 'Morning briefing', description: 'Weather, calendar and one useful article at 8 AM.', category: 'Daily', createdAt: daysAgo(4) },
  ];
}
