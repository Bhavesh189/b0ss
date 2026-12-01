/*
  Sample data used by the mock API while there is no backend.
  Shapes here are the contract the real API should follow.
*/

export const chats = [
  { id: 'main', title: 'Main chat', preview: 'Kal ka plan ready hai', updatedAt: '2026-12-01T20:40:00' },
  { id: 'portfolio', title: 'Portfolio redesign', preview: 'Hero section ke 3 options', updatedAt: '2026-12-01T18:10:00' },
  { id: 'trip-goa', title: 'Goa trip', preview: 'Flights under ₹6,000 found', updatedAt: '2026-11-30T21:05:00' },
  { id: 'gym', title: 'Workout plan', preview: 'Week 3: push / pull / legs', updatedAt: '2026-11-28T07:30:00' },
];

export const messagesByChat = {
  main: [
    {
      id: 'm1',
      role: 'assistant',
      content: 'Good evening, Bhavesh! Aaj kya banana hai? Code, plan, ya kuch creative?',
      createdAt: '2026-12-01T20:30:00',
    },
    {
      id: 'm2',
      role: 'user',
      content: 'Kal ke liye ek simple to-do plan bana de, aur 2 ghante coding ka slot bhi rakh.',
      createdAt: '2026-12-01T20:31:00',
    },
    {
      id: 'm3',
      role: 'assistant',
      content:
        "Ye raha kal ka plan:\n\n**Morning**\n- 9:00 — Emails aur standup\n- 10:00 — **Deep work: 2 ghante coding** (phone silent)\n\n**Afternoon**\n- 2:00 — Code review\n- 4:30 — Gym\n\nChahiye to main isko calendar me bhi daal doon. Bas `haan` bol do.",
      createdAt: '2026-12-01T20:31:20',
    },
  ],
};

export const goals = [
  {
    id: 'g1',
    title: 'Launch portfolio v2',
    status: 'on-track',
    progress: 62,
    nextStep: 'Finish project case studies',
    dueLabel: 'Dec 15',
  },
  {
    id: 'g2',
    title: 'Run a 10K',
    status: 'needs-attention',
    progress: 35,
    nextStep: 'Two easy runs this week',
    dueLabel: 'Jan 20',
  },
  {
    id: 'g3',
    title: 'Read 12 books this year',
    status: 'on-track',
    progress: 83,
    nextStep: 'Start book #11',
    dueLabel: 'Dec 31',
  },
];

export const feedPosts = [
  {
    id: 'f1',
    tag: 'For your work',
    title: 'React 19 actions can replace half your form boilerplate',
    body: 'A quick look at useActionState and how it fits the forms in your portfolio project.',
    readMinutes: 3,
  },
  {
    id: 'f2',
    tag: 'Your week',
    title: 'Three free evenings this week',
    body: 'Tuesday, Thursday and Saturday look open. Good slots for the 10K training runs.',
    readMinutes: 1,
  },
  {
    id: 'f3',
    tag: 'Worth knowing',
    title: 'Why vanilla CSS is having a moment',
    body: 'Nesting, container queries and :has() now ship in every major browser.',
    readMinutes: 4,
  },
];

export const ideas = [
  { id: 'i1', title: 'Weekly money check-in', description: 'A Sunday summary of what you spent and what is coming up.', category: 'Finance' },
  { id: 'i2', title: 'Code review buddy', description: 'Paste a PR link and get a friendly review before your team sees it.', category: 'Work' },
  { id: 'i3', title: 'Family photo reel', description: 'Turn your best photos from this month into a short reel.', category: 'Creative' },
  { id: 'i4', title: 'Morning briefing', description: 'Weather, calendar and one useful article at 8 AM.', category: 'Daily' },
];

export const libraryFiles = [
  { id: 'l1', name: 'Portfolio wireframes.pdf', type: 'pdf', size: '2.4 MB', updatedLabel: 'Today' },
  { id: 'l2', name: 'Goa itinerary.docx', type: 'doc', size: '84 KB', updatedLabel: 'Yesterday' },
  { id: 'l3', name: 'Budget 2026.xlsx', type: 'sheet', size: '120 KB', updatedLabel: 'Nov 28' },
  { id: 'l4', name: 'Pitch deck.pptx', type: 'slides', size: '5.1 MB', updatedLabel: 'Nov 20' },
  { id: 'l5', name: 'Diwali reel.mp4', type: 'video', size: '73 MB', updatedLabel: 'Nov 10' },
];

export const spaces = [
  { id: 's1', name: 'Habit tracker', description: 'Daily streaks for water, reading and workouts.', accent: '#ff7a59' },
  { id: 's2', name: 'Expense split', description: 'Who owes whom from the Goa trip.', accent: '#7b5cff' },
  { id: 's3', name: 'Recipe box', description: 'Maa ki recipes, saved and searchable.', accent: '#2f9e6a' },
];

export const voices = [
  { id: 'warm-indian', label: 'Warm', description: 'Calm Indian voice, friendly and clear' },
  { id: 'bright', label: 'Bright', description: 'Upbeat and energetic' },
  { id: 'deep', label: 'Deep', description: 'Low, steady and relaxed' },
  { id: 'soft', label: 'Soft', description: 'Gentle and quiet' },
];

export const suggestions = [
  'Plan my day tomorrow',
  'Review my React component',
  'Find a gift under ₹2,000',
  'Summarise this PDF',
];
