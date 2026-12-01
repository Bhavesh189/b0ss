// Armory platforms for the dev mock API. Programs and reports are only
// filled in when VITE_MOCK_SEED=true.
import { daysAgo, minutesAgo } from '../utils';

const SEED_PROGRAMS = [
  {
    id: 'prg_h1_acme', platform: 'hackerone', handle: 'acme', name: 'Acme Cloud', url: 'https://hackerone.com/acme',
    state: 'public', submissionState: 'open', offersBounties: true, bountyRange: { min: 100, max: 15000, currency: 'USD' },
    scopeCounts: { inScope: 3, outOfScope: 1 }, updatedAt: daysAgo(2),
    scopes: [
      { id: 'sc_1', assetType: 'wildcard', identifier: '*.acme.example', inScope: true, eligibleForBounty: true, maxSeverity: 'critical', instruction: 'Production only.' },
      { id: 'sc_2', assetType: 'url', identifier: 'api.acme.example', inScope: true, eligibleForBounty: true, maxSeverity: 'critical', instruction: '' },
      { id: 'sc_3', assetType: 'android', identifier: 'com.acme.app', inScope: true, eligibleForBounty: false, maxSeverity: 'medium', instruction: 'Latest Play Store build.' },
      { id: 'sc_4', assetType: 'url', identifier: 'blog.acme.example', inScope: false, eligibleForBounty: false, maxSeverity: 'none', instruction: 'Third-party hosted.' },
    ],
  },
  {
    id: 'prg_bc_fin', platform: 'bugcrowd', handle: 'northwind-fin', name: 'Northwind Finance', url: 'https://bugcrowd.com/northwind-fin',
    state: 'private', submissionState: 'open', offersBounties: true, bountyRange: { min: 150, max: 8000, currency: 'USD' },
    scopeCounts: { inScope: 2, outOfScope: 0 }, updatedAt: daysAgo(5),
    scopes: [
      { id: 'sc_5', assetType: 'url', identifier: 'app.northwind.example', inScope: true, eligibleForBounty: true, maxSeverity: 'critical', instruction: '' },
      { id: 'sc_6', assetType: 'api', identifier: 'api.northwind.example/v2', inScope: true, eligibleForBounty: true, maxSeverity: 'high', instruction: 'Use test accounts only.' },
    ],
  },
];

const SEED_REPORTS = [
  { id: 'rep_1', platform: 'hackerone', programId: 'prg_h1_acme', programName: 'Acme Cloud', title: 'IDOR on /api/invoices exposes other tenants', state: 'triaged', severity: 'high', bounty: null, url: null, submittedAt: daysAgo(3), updatedAt: minutesAgo(300) },
  { id: 'rep_2', platform: 'hackerone', programId: 'prg_h1_acme', programName: 'Acme Cloud', title: 'Stored XSS in workspace name', state: 'resolved', severity: 'medium', bounty: { amount: 750, currency: 'USD' }, url: null, submittedAt: daysAgo(24), updatedAt: daysAgo(10) },
  { id: 'rep_3', platform: 'bugcrowd', programId: 'prg_bc_fin', programName: 'Northwind Finance', title: 'Rate limit bypass on OTP verification', state: 'new', severity: 'medium', bounty: null, url: null, submittedAt: daysAgo(1), updatedAt: daysAgo(1) },
];

export function createArmoryState({ seed }) {
  const connections = seed
    ? { hackerone: { account: { handle: 'alex_r' }, maskedKey: '••••7f3a', connectedAt: daysAgo(12), lastSyncedAt: minutesAgo(42) } }
    : {};
  return {
    connections,
    programs: seed ? SEED_PROGRAMS : [],
    reports: seed ? SEED_REPORTS : [],
  };
}
