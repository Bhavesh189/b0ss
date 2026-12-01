import { minutesAgo, daysAgo } from '../utils';

export function createChats() {
  return [
    { id: 'chat_plan', title: 'Plan for tomorrow', preview: 'Kal ka plan ready hai', createdAt: minutesAgo(40), updatedAt: minutesAgo(38) },
    { id: 'chat_portfolio', title: 'Portfolio redesign', preview: 'Hero section ke 3 options', createdAt: daysAgo(1), updatedAt: minutesAgo(180) },
    { id: 'chat_trip', title: 'Weekend trip', preview: 'Flights under ₹6,000 found', createdAt: daysAgo(2), updatedAt: daysAgo(1) },
    { id: 'chat_gym', title: 'Workout plan', preview: 'Week 3: push / pull / legs', createdAt: daysAgo(6), updatedAt: daysAgo(3) },
  ];
}

export function createMessages() {
  return {
    chat_plan: [
      {
        id: 'msg_1',
        role: 'user',
        content: 'Kal ke liye ek simple to-do plan bana de, aur 2 ghante coding ka slot bhi rakh.',
        createdAt: minutesAgo(40),
      },
      {
        id: 'msg_2',
        role: 'assistant',
        content:
          "Ye raha kal ka plan:\n\n### Morning\n- 9:00 — Emails aur standup\n- 10:00 — **Deep work: 2 ghante coding** (phone silent)\n\n### Afternoon\n- 2:00 — Code review\n- 4:30 — Gym\n\nChahiye to main isko calendar me bhi daal doon. Bas `haan` bol do.",
        createdAt: minutesAgo(39),
      },
      { id: 'msg_3', role: 'user', content: 'Perfect, thanks!', createdAt: minutesAgo(38) },
      {
        id: 'msg_4',
        role: 'assistant',
        content: 'Anytime! Kal subah 8:45 pe ek reminder bhej dunga.',
        createdAt: minutesAgo(38),
      },
    ],
    chat_portfolio: [
      { id: 'msg_5', role: 'user', content: 'Mere portfolio ke hero section ke liye ideas do', createdAt: minutesAgo(190) },
      {
        id: 'msg_6',
        role: 'assistant',
        content:
          'Teen options:\n\n1. **Terminal intro** — typing animation me tumhara naam aur stack\n2. **Big statement** — ek bold line + 2 featured projects\n3. **Live code card** — ek chhota interactive React component\n\nMera vote **option 1** ko hai, tumhare dev brand ke saath fit baithta hai.',
        createdAt: minutesAgo(180),
      },
    ],
  };
}
