// Sample hunts, only loaded when VITE_MOCK_SEED=true (see ../db.js)
import { minutesAgo, daysAgo } from '../utils';

export function createChats() {
  return [
    { id: 'chat_recon', title: 'Recon: acme.example', preview: 'Found 14 live subdomains', createdAt: minutesAgo(40), updatedAt: minutesAgo(38) },
    { id: 'chat_idor', title: 'IDOR on /api/invoices', preview: 'Report draft ready', createdAt: daysAgo(1), updatedAt: minutesAgo(180) },
    { id: 'chat_scope', title: 'Scope review: fintech program', preview: '3 assets out of scope', createdAt: daysAgo(2), updatedAt: daysAgo(1) },
  ];
}

export function createMessages() {
  return {
    chat_recon: [
      { id: 'msg_1', role: 'user', content: 'Start passive recon on acme.example and list live hosts.', createdAt: minutesAgo(40) },
      {
        id: 'msg_2',
        role: 'assistant',
        content:
          'Passive recon is done. **14 live subdomains**, 3 worth a closer look:\n\n| Host | Status | Note |\n| --- | --- | --- |\n| `api.acme.example` | 200 | GraphQL endpoint, introspection on |\n| `staging.acme.example` | 401 | Basic auth, old build |\n| `files.acme.example` | 403 | S3-backed, check bucket policy |\n\nNext step:\n\n```bash\nhttpx -l live.txt -title -tech-detect -o fingerprint.txt\n```\n\nWant me to fingerprint them and check each against the program scope?',
        createdAt: minutesAgo(39),
      },
      { id: 'msg_3', role: 'user', content: 'Yes, and skip anything out of scope.', createdAt: minutesAgo(38) },
      { id: 'msg_4', role: 'assistant', content: 'On it. I will only touch assets listed as in scope and flag the rest.', createdAt: minutesAgo(38) },
    ],
    chat_scope: [
      { id: 'msg_s1', role: 'user', content: 'https://hackerone.com/example-program', createdAt: daysAgo(1) },
      {
        id: 'msg_s2',
        role: 'assistant',
        content: '**Example Program** (HackerOne, public, bounties) is verified: https://hackerone.com/example-program\n\n- In scope: `*.example-program.com` (max critical)\n- Out of scope: `admin.example-program.com`\n- Rules: no DoS, send the X-Bug-Bounty header.',
        choices: [
          { id: 'start_hunt', label: 'Start hunt', reply: 'Start the hunt' },
          { id: 'not_now', label: 'Not now', reply: 'Not now' },
        ],
        createdAt: daysAgo(1),
      },
    ],
  };
}
