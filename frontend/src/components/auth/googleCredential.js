/*
  One Google credential, delivered to the button the user actually touched.

  Google Identity Services initialize() is a page-global singleton: every
  mounted GoogleButton used to call it with its own callback, so the LAST
  card to mount owned every button on screen. With an inline recharge card
  in the chat history and a gate card at the composer, clicking the inline
  button ran the composer's handler (busy/error on the wrong card, stale
  isGuest captured at mount) — and a card that had since unmounted could
  still receive the credential and fire its API call.

  Now GIS is initialized once with a dispatcher into this router. Each
  button registers its handler and arms itself when the user touches it
  (hover, focus, or its iframe taking focus on click); dispatch goes to
  the armed button, falling back to the most recently mounted one.
  Unmounted buttons are removed and can never receive a credential.
*/

export function createCredentialRouter() {
  const entries = []; // { handler } in mount order
  let armed = null;

  return {
    register(handler) {
      const entry = { handler: typeof handler === 'function' ? handler : null };
      entries.push(entry);
      return {
        arm() {
          if (entries.includes(entry)) armed = entry;
        },
        unregister() {
          const index = entries.indexOf(entry);
          if (index !== -1) entries.splice(index, 1);
          if (armed === entry) armed = null;
        },
      };
    },
    dispatch(credential) {
      if (typeof credential !== 'string' || credential === '') return false;
      const target = armed?.handler && entries.includes(armed)
        ? armed
        : [...entries].reverse().find((entry) => entry.handler);
      armed = null; // one credential per touch
      if (!target?.handler) return false;
      try {
        target.handler(credential);
      } catch {
        // A card's handler failing must not break GIS or the next sign-in.
      }
      return true;
    },
  };
}

const shared = createCredentialRouter();

export const registerGoogleCredentialHandler = (handler) => shared.register(handler);
export const dispatchGoogleCredential = (credential) => shared.dispatch(credential);
