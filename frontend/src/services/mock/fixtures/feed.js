// Sample feed, only loaded when VITE_MOCK_SEED=true
import { daysAgo, minutesAgo } from '../utils';

export function createFeed() {
  return [
    { id: 'post_1', tag: 'For your hunts', title: 'GraphQL introspection is still the easiest win', body: 'How to map a schema quickly and which queries tend to leak data.', readMinutes: 4, publishedAt: minutesAgo(90) },
    { id: 'post_2', tag: 'Programs', title: 'Two programs you follow widened their scope', body: 'New wildcard assets were added this week. Check them before everyone else does.', readMinutes: 1, publishedAt: minutesAgo(300) },
    { id: 'post_3', tag: 'Reporting', title: 'Write impact first, steps second', body: 'Triage teams read the first paragraph. Make it count.', readMinutes: 3, publishedAt: daysAgo(1) },
  ];
}
