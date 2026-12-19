/*
  One top-up order at a time, across every Buy button on screen.

  Each recharge card / wallet grid keeps its own busy state, so two
  inline cards in one chat history (or a fast double-tap before the
  disabled state lands) could each POST /wallet/topups and mint two
  awaiting-payment orders for one intent. This shared flight admits
  the first caller only; a concurrent duplicate resolves null — no
  second order, and no second UPI dialog for the same payment.
  Once the first settles (success or failure) the next buy is fresh.
*/
export function createTopupFlight(create) {
  let inFlight = false;
  return async (args) => {
    if (inFlight) return null;
    if (typeof create !== 'function') throw new TypeError('createTopup is not available');
    inFlight = true;
    try {
      return await create(args);
    } finally {
      inFlight = false;
    }
  };
}

let sharedInFlight = false;

/** Buy through the one shared flight; null means a buy is already running. */
export async function createTopupOnce(create, args) {
  if (sharedInFlight) return null;
  if (typeof create !== 'function') throw new TypeError('createTopup is not available');
  sharedInFlight = true;
  try {
    return await create(args);
  } finally {
    sharedInFlight = false;
  }
}
