// Account state for the dev mock API. Sample sessions, wallet history and grants only with VITE_MOCK_SEED=true.
import { DEFAULT_PERMISSIONS } from '../../../config/app';
import { daysAgo, minutesAgo } from '../utils';

export function createAccountState({ seed }) {
  return {
    sessions: [
      { id: 'ses_current', device: 'This browser', location: null, lastActiveAt: new Date().toISOString(), current: true },
      ...(seed ? [{ id: 'ses_phone', device: 'Safari on iPhone', location: 'Mumbai, IN', lastActiveAt: daysAgo(2), current: false }] : []),
    ],
    connections: seed ? { github: { account: 'alex-rivera', connectedAt: daysAgo(8) } } : {},
    wallet: {
      balance: { amount: seed ? 125000 : 0, currency: 'INR' },
      credits: seed ? 1250000 : 0,
      tokens: seed ? 1250000 : 0,
      paymentsAvailable: false,
      packs: [
        { id: 'starter', name: 'Starter', tokens: 250000, credits: 250000, price: { amount: 9900, currency: 'INR' } },
        { id: 'hunter', name: 'Hunter', tokens: 1500000, credits: 1500000, price: { amount: 49900, currency: 'INR' }, badge: 'Popular' },
        { id: 'pro', name: 'Pro', tokens: 5000000, credits: 5000000, price: { amount: 149900, currency: 'INR' } },
      ],
      minCustomAmount: 10000,
    },
    transactions: seed
      ? [
          { id: 'txn_1', type: 'topup', description: 'Top-up · 1,200 credits', amount: { amount: 99900, currency: 'INR' }, credits: 1200, status: 'succeeded', createdAt: daysAgo(6) },
          { id: 'txn_2', type: 'usage', description: 'Hunt: Recon acme.example', amount: null, credits: -48, status: 'succeeded', createdAt: minutesAgo(40) },
        ]
      : [],
    permissions: { ...DEFAULT_PERMISSIONS },
    grants: seed ? [{ id: 'grant_1', label: 'Read GitHub repositories', connectorId: 'github', grantedAt: daysAgo(8) }] : [],
  };
}

