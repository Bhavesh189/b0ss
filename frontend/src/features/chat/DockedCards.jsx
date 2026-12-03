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
  // Cards that just left the dock stay a moment so they can animate out
  const [leaving, setLeaving] = useState([]);
  const previous = useRef(cards);

  useEffect(() => {
    const ids = new Set(cards.map((card) => card.id));
    const gone = previous.current.filter((card) => !ids.has(card.id));
    previous.current = cards;
    if (!gone.length) return undefined;
    setLeaving((current) => [...current.filter((card) => !ids.has(card.id)), ...gone]);
    const timer = setTimeout(() => setLeaving((current) => current.filter((card) => !gone.includes(card))), LEAVE_MS);
    return () => clearTimeout(timer);
  }, [cards]);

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
