import { ROUTES } from '../../config/app.js';

// Where each checklist step sends the user. Pure, so the frontend tests can
// cover it without rendering: a step with no destination is done already (or
// needs nothing), so its row is never a link.
//   'composer' is special: the hunt starts in the home composer, so the row
//   focuses it instead of navigating anywhere.
export const ONBOARDING_STEP_ORDER = Object.freeze(['account', 'platform', 'hunt', 'finding', 'wallet']);

export const ONBOARDING_STEP_ICONS = Object.freeze(Object.assign(Object.create(null), {
  account: 'user',
  platform: 'armory',
  hunt: 'scope',
  finding: 'bug',
  wallet: 'wallet',
}));

export function stepDestination(stepId, { isGuest }) {
  switch (stepId) {
    case 'account':
      return isGuest ? ROUTES.signup : null;
    case 'platform':
      return ROUTES.armory;
    case 'hunt':
      return 'composer';
    case 'finding':
      return ROUTES.warRoom;
    case 'wallet':
      return ROUTES.settingsSection('wallet');
    default:
      return null;
  }
}
