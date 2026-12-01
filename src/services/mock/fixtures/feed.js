import { daysAgo, minutesAgo } from '../utils';

export function createFeed() {
  return [
    { id: 'post_1', tag: 'For your work', title: 'React 19 actions can replace half your form boilerplate', body: 'A quick look at useActionState and how it fits the forms in your portfolio project.', readMinutes: 3, publishedAt: minutesAgo(90) },
    { id: 'post_2', tag: 'Your week', title: 'Three free evenings this week', body: 'Tuesday, Thursday and Saturday look open. Good slots for the 10K training runs.', readMinutes: 1, publishedAt: minutesAgo(300) },
    { id: 'post_3', tag: 'Worth knowing', title: 'Why vanilla CSS is having a moment', body: 'Nesting, container queries and :has() now ship in every major browser.', readMinutes: 4, publishedAt: daysAgo(1) },
    { id: 'post_4', tag: 'Security', title: 'Rotate your API tokens on a schedule', body: 'Short-lived, least-privilege tokens limit the damage if one ever leaks.', readMinutes: 2, publishedAt: daysAgo(2) },
  ];
}
