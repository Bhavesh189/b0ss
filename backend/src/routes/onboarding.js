/**
 * /onboarding — the first-run "Get set up" checklist.
 *   GET  /onboarding          (the caller's checklist state)
 *   POST /onboarding/dismiss  (hide it / show it again)
 *
 * Every step's done-state is derived from the caller's real account data —
 * nothing here is hardcoded or faked:
 *   account  — a full (non-guest) account
 *   platform — any Armory platform linked (a verified token, see connectCards)
 *   hunt     — at least one chat/hunt started
 *   finding  — at least one finding node in the War Room graph
 *   wallet   — a token balance above zero (User.credits, the spendable balance)
 *
 * The dismissed flag lives in the caller's own per-user storage, next to
 * their chats and graph nodes — never in auth, never shared between users.
 */
import { Router } from 'express';
import { z } from 'zod';
import { asyncHandler } from '../lib/errors.js';
import { validate } from '../middleware/validate.js';
import { User } from '../db/models/account.js';
import { userData } from '../storage/userData.js';
import { availablePlatformIds, isPlatformConnected } from '../services/connectCards.js';
import { isSafeChatId } from '../services/chats.js';

export const ONBOARDING_STEP_IDS = Object.freeze(['account', 'platform', 'hunt', 'finding', 'wallet']);
const STATE_ID = 'state';

async function readDismissed(userId) {
  const state = await userData(userId).onboarding.get(STATE_ID);
  return state?.dismissed === true;
}

async function computeState(userId) {
  const [user, chats, nodes, platformFlags] = await Promise.all([
    User.findById(userId, { isGuest: 1, credits: 1 }).lean(),
    userData(userId).chats.all(),
    userData(userId).graphNodes.all(),
    Promise.all(availablePlatformIds().map((platform) => isPlatformConnected(userId, platform))),
  ]);
  // Done fails closed on torn/imported shapes: only what the writers
  // really mint counts. A guest row with its isGuest flag torn away is
  // not a full account (!undefined), a string/boolean credits value
  // must not coerce past `> 0`, a junk-id chat row listChats drops is
  // not a started hunt, and a finding node addNode would refuse to
  // mint (no label) is not a finding.
  const doneById = {
    account: user?.isGuest === false,
    platform: platformFlags.some(Boolean),
    hunt: chats.some((c) => isSafeChatId(c?.id)),
    finding: nodes.some((n) => n?.type === 'finding'
      && typeof n.label === 'string' && n.label.trim().length > 0),
    wallet: Number.isFinite(user?.credits) && user.credits > 0,
  };
  const steps = ONBOARDING_STEP_IDS.map((id) => ({ id, done: doneById[id] }));
  const doneCount = steps.filter((s) => s.done).length;
  return { dismissed: await readDismissed(userId), steps, doneCount, total: steps.length };
}

export function onboardingRoutes() {
  const r = Router();

  r.get('/onboarding', asyncHandler(async (req, res) => {
    res.json(await computeState(req.userId));
  }));

  r.post('/onboarding/dismiss', validate({
    body: z.object({ dismissed: z.boolean() }).strict(),
  }), asyncHandler(async (req, res) => {
    const { dismissed } = req.body;
    await userData(req.userId).onboarding.update((items) => {
      const state = items.find((x) => x.id === STATE_ID);
      if (state) state.dismissed = dismissed;
      else items.push({ id: STATE_ID, dismissed });
    });
    res.json(await computeState(req.userId));
  }));

  return r;
}
