// Sample disclosed findings, only loaded when VITE_MOCK_SEED=true (dev only)
import { daysAgo } from '../utils';

export function createFeed() {
  return [
    {
      id: 'dsc_1', credit: 'B0SS', platform: 'hackerone', platformName: 'HackerOne', program: 'Example Inc.', title: 'SSRF in the image proxy', severity: 'critical', priority: 'P1',
      timeline: [
        { at: daysAgo(40), label: 'Hunt started' }, { at: daysAgo(40), label: 'Mapped the attack surface' }, { at: daysAgo(39), label: 'Wrote up the finding' },
        { at: daysAgo(39), label: 'Submitted to HackerOne' }, { at: daysAgo(37), label: 'Triaged by the program' }, { at: daysAgo(20), label: 'Fixed by the program' }, { at: daysAgo(3), label: 'Publicly disclosed' },
      ],
      disclosedAt: daysAgo(3), publicUrl: 'https://hackerone.com/reports/0', mine: true,
    },
  ];
}
