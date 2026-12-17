/*
  HuntTools — this hunt's scope and hunt options, tucked inside the B0SS
  panel (desktop) / avatar sheet (phones) instead of piled in strips on
  top of the chat (Bhavesh, 2026-12-17: the top must stay simple).
  Renders nothing on the home screen or when there is no scope/option.
*/
import { useEffect, useState } from 'react';
import { api } from '../../services';
import ScopePanel from '../chat/ScopePanel';
import HuntOptionsPanel from '../chat/HuntOptionsPanel';
import './HuntTools.css';

export default function HuntTools({ chatId }) {
  const [scope, setScope] = useState(null);

  useEffect(() => {
    setScope(null);
    if (!chatId) return undefined;
    let live = true;
    api.chats.scope(chatId).then((next) => { if (live) setScope(next); }).catch(() => {});
    return () => { live = false; };
  }, [chatId]);

  if (!chatId) return null;
  return (
    <div className="hunt-tools">
      <ScopePanel scope={scope} />
      <HuntOptionsPanel chatId={chatId} />
    </div>
  );
}
