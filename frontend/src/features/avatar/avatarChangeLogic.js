/*
  avatarChangeLogic.js (Cycle 22)
  ---------------------------------------------------------------------------
  Pure helpers for the per-user B0SS avatar change flow, kept free of
  React/DOM so they are unit-testable. The name is always B0SS; only
  the avatar is changeable.
*/

/** Text dropped into the composer by "Change avatar" (Bhavesh's flow). */
export const CHANGE_AVATAR_DRAFT = 'Change avatar to ';

/** The assistant's name on every surface, whatever settings claim. */
export const ASSISTANT_NAME = 'B0SS';

export function optionLabel(option) {
  return `Option ${option?.index ?? '?'}`;
}

/**
 * What the avatar surfaces should show for a state view from
 * GET /avatar: the custom image when one is active, else the default
 * hooded grey bot (drawn by BotFigure). Animated variants of the
 * default bot do not exist for a custom still image — labelled, not
 * faked.
 */
export function avatarDisplay(state) {
  if (state?.active?.imageUrl) {
    return {
      kind: 'custom',
      name: ASSISTANT_NAME,
      imageUrl: state.active.imageUrl,
      hash: state.active.hash ?? null,
      animated: Boolean(state.active.animated),
      source: state.active.source ?? null,
    };
  }
  return { kind: 'default', name: ASSISTANT_NAME, imageUrl: null, hash: null, animated: true, source: 'default' };
}

/** Pending options grouped by their latest set, in pick order. */
export function latestOptions(state) {
  const options = Array.isArray(state?.options) ? state.options : [];
  if (!options.length) return [];
  const latestSet = options[options.length - 1].setId;
  return options.filter((o) => o.setId === latestSet).sort((a, b) => a.index - b.index);
}

export function generationNote(state) {
  if (state?.generation?.configured) {
    return {
      configured: true,
      tokenCostPerOption: state.generation.tokenCostPerOption ?? null,
    };
  }
  return { configured: false, tokenCostPerOption: null };
}
