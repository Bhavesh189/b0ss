/*
  DockedCards
  ---------------------------------------------------------------------------
  Open Connect / Secure Vault cards, docked right above the input box (one
  per platform, see threadCards.splitCards). Each slides in when it appears
  and fades out when it's answered (it then lives on in the thread history).
*/
import { useEffect, useRef, useState } from 'react';
import SecureCard from '../cards/SecureCard';
import { t } from '../../i18n';

const LEAVE_MS = 180;

export default function DockedCards({ cards, onResolved }) {
  // Cards that just left the dock stay a moment so they can animate out.
  // Worked out DURING render (not in an effect): an effect let the dock vanish
  // for one frame and come back to animate, so the chat jumped twice.
  const [leaving, setLeaving] = useState([]);
  const [previous, setPrevious] = useState(cards);
  const timers = useRef(new Map());

  const idsKey = cards.map((card) => card.id).join('|');
  const previousKey = previous.map((card) => card.id).join('|');
  if (idsKey !== previousKey) {
    const ids = new Set(cards.map((card) => card.id));
    const gone = previous.filter((card) => !ids.has(card.id));
    const goneIds = new Set(gone.map((card) => card.id));
    setPrevious(cards);
    if (gone.length) setLeaving((current) => [...current.filter((card) => !ids.has(card.id) && !goneIds.has(card.id)), ...gone]);
    else if (leaving.some((card) => ids.has(card.id))) setLeaving((current) => current.filter((card) => !ids.has(card.id)));
  }

  // Each leaving card is removed after its own LEAVE_MS (never reset by later
  // list changes, which once left an invisible card holding space after Ignore)
  useEffect(() => {
    const live = timers.current;
    for (const card of leaving) {
      if (live.has(card.id)) continue;
      live.set(
        card.id,
        setTimeout(() => {
          live.delete(card.id);
          setLeaving((current) => current.filter((item) => item.id !== card.id));
        }, LEAVE_MS),
      );
    }
  }, [leaving]);

  useEffect(() => {
    const live = timers.current;
    return () => live.forEach((timer) => clearTimeout(timer));
  }, []);

  if (!cards.length && !leaving.length) return null;
  return (
    <div className="chat-page__dock" aria-label={t('secureCards.waiting')}>
      {cards.map((card) => (
        <div key={card.id} className="chat-page__dock-item">
          <SecureCard card={{ ...card, approvalId: card.id }} compact docked onResolved={(update) => onResolved(card.id, update)} />
        </div>
      ))}
      {leaving.map((card) => (
        <div key={card.id} className="chat-page__dock-item chat-page__dock-item--leaving" aria-hidden="true" inert="">
          <SecureCard card={{ ...card, approvalId: card.id }} compact docked />
        </div>
      ))}
    </div>
  );
}
