import { daysAgo } from '../utils';

export function createSpaces() {
  return [
    { id: 'space_1', name: 'Habit tracker', description: 'Daily streaks for water, reading and workouts.', accent: '#ff7a59', url: null, createdAt: daysAgo(5) },
    { id: 'space_2', name: 'Expense split', description: 'Who owes whom from the weekend trip.', accent: '#7b5cff', url: null, createdAt: daysAgo(9) },
    { id: 'space_3', name: 'Recipe box', description: 'Family recipes, saved and searchable.', accent: '#2f9e6a', url: null, createdAt: daysAgo(14) },
  ];
}
