/*
  Links that open a call. A call started from a hunt carries that hunt's id
  (/call?chat=<id>), so the call continues the SAME conversation: the call
  screen shows that hunt beside the avatar and every spoken turn is saved
  into it. Started anywhere else, the call has no hunt.
*/
import { useMatch } from 'react-router-dom';
import { ROUTES } from '../../config/app';

export const callPath = (chatId) => (chatId ? `${ROUTES.call}?chat=${encodeURIComponent(chatId)}` : ROUTES.call);

/** The call link for wherever the user is now (works inside or outside the hunt route). */
export function useCallPath() {
  const match = useMatch('/chat/:chatId');
  return callPath(match?.params.chatId ?? null);
}
