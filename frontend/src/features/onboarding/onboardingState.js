/*
  Pure coercion for GET /onboarding at the edge. The checklist used the
  payload raw: a non-array steps list or a null row crashed Home, an
  unknown step id rendered missing i18n keys with no icon, a truthy
  string done/dismissed fabricated progress or hid setup entirely, and
  the supplied doneCount/total were trusted, so junk counts could hide
  the checklist ("99 of 5") or render objects as progress. Only the
  known steps survive, in canonical order, duplicates keep first, only
  the exact boolean true the backend sends counts as done/dismissed,
  and counts are recomputed from the coerced steps. A payload with no
  known step is null (nothing to show); valid payloads are exact.
*/

import { ONBOARDING_STEP_ORDER } from './steps.js';

const KNOWN = new Set(ONBOARDING_STEP_ORDER);
const obj = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : null);

export function onboardingState(data) {
  const raw = obj(data);
  if (!raw || !Array.isArray(raw.steps)) return null;
  const byId = new Map();
  for (const entry of raw.steps) {
    const step = obj(entry);
    if (!step || !KNOWN.has(step.id) || byId.has(step.id)) continue;
    byId.set(step.id, { id: step.id, done: step.done === true });
  }
  if (byId.size === 0) return null;
  const steps = ONBOARDING_STEP_ORDER.filter((id) => byId.has(id)).map((id) => byId.get(id));
  const doneCount = steps.filter((step) => step.done).length;
  return {
    dismissed: raw.dismissed === true,
    steps,
    doneCount,
    total: steps.length,
    complete: doneCount >= steps.length,
    nextStep: steps.find((step) => !step.done) ?? null,
  };
}
