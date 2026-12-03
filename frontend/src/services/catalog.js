/*
  Product catalogues the server also returns (GET /armory/platforms,
  GET /connectors). They describe what B0SS supports, not user data, so the
  dev mock API and the pre-launch standby adapter can show them too.
*/

// GET /armory/platforms, minus the per-user status fields
export const PLATFORM_CATALOG = [
  {
    id: 'hackerone',
    name: 'HackerOne',
    description: 'Programs, scope and your reports from HackerOne.',
    website: 'https://hackerone.com',
    availability: 'available',
    tokenUrl: 'https://hackerone.com/settings/api_token/edit',
    credentialFields: [
      { key: 'username', label: 'API token identifier', type: 'text', placeholder: 'e.g. b0ss-sync', hint: 'The name you gave the token. This is not your login email.' },
      { key: 'token', label: 'API token', type: 'secret', placeholder: 'Paste the token value' },
    ],
  },
  {
    id: 'bugcrowd',
    name: 'Bugcrowd',
    description: 'Engagements, scope and your submissions from Bugcrowd.',
    website: 'https://bugcrowd.com',
    availability: 'available',
    tokenUrl: 'https://bugcrowd.com/settings/api_credentials',
    credentialFields: [
      { key: 'token', label: 'API token', type: 'secret', placeholder: 'username:secret', hint: 'The full token value, in the form username:secret.' },
    ],
  },
  { id: 'intigriti', name: 'Intigriti', description: '', website: 'https://www.intigriti.com', availability: 'coming_soon', tokenUrl: null, credentialFields: [] },
  { id: 'yeswehack', name: 'YesWeHack', description: '', website: 'https://www.yeswehack.com', availability: 'coming_soon', tokenUrl: null, credentialFields: [] },
];


// GET /connectors, minus the per-user status fields. `kind: 'armory'` items are linked on the Armory page.
export const CONNECTOR_CATALOG = [
  { id: 'hackerone', name: 'HackerOne', category: 'Bug bounty', kind: 'armory', availability: 'available', description: 'Programs, scope and reports via an API token.' },
  { id: 'bugcrowd', name: 'Bugcrowd', category: 'Bug bounty', kind: 'armory', availability: 'available', description: 'Engagements, scope and submissions via an API token.' },
  { id: 'github', name: 'GitHub', category: 'Code', kind: 'oauth', availability: 'available', description: 'Read repositories you choose for code review and recon.' },
  { id: 'gmail', name: 'Gmail', category: 'Email', kind: 'oauth', availability: 'coming_soon', description: 'Draft and send reports and replies, with your approval.' },
  { id: 'google_calendar', name: 'Google Calendar', category: 'Productivity', kind: 'oauth', availability: 'coming_soon', description: 'Plan hunts and get reminded of program deadlines.' },
  { id: 'google_drive', name: 'Google Drive', category: 'Files', kind: 'oauth', availability: 'coming_soon', description: 'Pull notes and evidence from your Drive.' },
  { id: 'slack', name: 'Slack', category: 'Messaging', kind: 'oauth', availability: 'coming_soon', description: 'Get alerts for new scope and report updates.' },
  { id: 'notion', name: 'Notion', category: 'Notes', kind: 'oauth', availability: 'coming_soon', description: 'Keep hunt notes and write-ups in sync.' },
  // Need the platform's own app review before they can work: tiles only for now
  { id: 'whatsapp', name: 'WhatsApp', category: 'Communication', kind: 'oauth', availability: 'coming_soon', description: 'Get hunt updates and alerts on WhatsApp.' },
  { id: 'linkedin', name: 'LinkedIn', category: 'Social', kind: 'oauth', availability: 'coming_soon', description: 'Share disclosed findings from your profile.' },
  { id: 'instagram', name: 'Instagram', category: 'Social', kind: 'oauth', availability: 'coming_soon', description: 'Post disclosed findings to your account.' },
  { id: 'facebook', name: 'Facebook', category: 'Social', kind: 'oauth', availability: 'coming_soon', description: 'Post disclosed findings to your Page.' },
];
