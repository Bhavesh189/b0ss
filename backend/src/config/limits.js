/**
 * Product limits shared by validation and services.
 * They mirror the frontend's src/config/app.js so both sides agree.
 */
export const LIMITS = Object.freeze({
  messageChars: 8000,
  attachmentsPerMessage: 10,
  fileBytes: 25 * 1024 * 1024,
  avatarBytes: 5 * 1024 * 1024,
  passwordMinChars: 10,
  passwordMaxChars: 200,
  ttsChars: 1000,
  nameChars: 60,
  titleChars: 200,
  defaultPageSize: 20,
  maxPageSize: 100,
});

export const SETTINGS_DEFAULTS = Object.freeze({
  theme: 'system',
  colorTheme: 'default',
  fontSize: 'default',
  assistantName: 'B0SS',
  replyLanguage: 'en',
  voiceId: null,
  speakingStyle: 'balanced',
  assistantAvatar: 'hacker',
  notifications: true,
  proactiveTips: true,
  improveModels: false,
  sidebarWidth: 256,
  sidebarCollapsed: false,
  // Calls always end by themselves after a silent check-in (saves server cost).
  // Not a user choice any more: getSettings() forces it on and the voice
  // socket applies the idle rule regardless of this value.
  callAutoHangup: true,
});

export const PERMISSION_DEFAULTS = Object.freeze({
  autoRunHunts: false,
  useConnectors: true,
  sendEmails: false,
  requireApproval: true,
  activeScanning: false,
});

/** Agent activity states, as understood by the frontend avatar. */
export const STATUS_STATES = ['thinking', 'searching', 'scanning', 'recon', 'writing', 'idle'];
