/*
  IncomingCall — B0SS rings the user (full screen, every open tab).

  Comes from the live event stream (call_ringing / call_ring_ended) and a
  GET /rings on load (a tab opened from a push notification, or one that
  missed the event). Answer opens the normal call screen in that hunt with
  ?ring=<id>, and B0SS speaks the update first. Decline, or no answer before
  it expires, leaves a missed-call note + the update in the hunt (server).
  "Send a message" posts the user's text into that hunt instead.

  Only one tab plays the ringtone (ringState.claimRingtone); without a prior
  tap on the page the browser blocks sound, so it rings visually (+ vibration
  where the device supports it).
*/
import { useCallback, useEffect, useRef, useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import Avatar from '../avatar';
import Icon from '../../components/Icon';
import { useSettings } from '../../context/SettingsContext';
import { t } from '../../i18n';
import { api } from '../../services';
import { onLiveEvent } from '../../services/liveSync';
import { callPath } from '../call/callLink';
import { activeRing, claimRingtone, nextRings, ringSecondsLeft } from './ringState';
import { primeRingtone, startRingtone } from './ringtone';
import './IncomingCall.css';

const TAB_ID = Math.random().toString(36).slice(2);

export default function IncomingCall() {
  const navigate = useNavigate();
  const location = useLocation();
  const { settings } = useSettings();
  const [rings, setRings] = useState([]);
  const [now, setNow] = useState(() => Date.now());
  const [mode, setMode] = useState('ring'); // 'ring' | 'message'
  const [text, setText] = useState('');
  const [isBusy, setIsBusy] = useState(false);
  const [error, setError] = useState('');
  const inputRef = useRef(null);
  const ring = activeRing(rings, now);
  const name = settings?.assistantName || 'B0SS';

  // Live events + a fetch on load / resync
  useEffect(() => {
    const refresh = () =>
      api.rings
        ?.list()
        .then((res) => setRings((list) => nextRings(list, { type: 'rings', items: res.items }, Date.now())))
        .catch(() => {});
    refresh();
    const stopPrime = primeRingtone();
    const off = onLiveEvent((event) => {
      if (event.type === 'call_ringing' || event.type === 'call_ring_ended') setRings((list) => nextRings(list, event, Date.now()));
      else if (event.type === 'resync') refresh();
    });
    return () => {
      off();
      stopPrime();
    };
  }, []);

  // Countdown + local expiry
  useEffect(() => {
    if (!ring) return undefined;
    const timer = setInterval(() => {
      setNow(Date.now());
      setRings((list) => nextRings(list, null, Date.now()));
    }, 1000);
    return () => clearInterval(timer);
  }, [ring]);

  // Ringtone (one tab) + vibration while ringing and not typing a message
  const ringId = ring?.id ?? null;
  useEffect(() => {
    if (!ringId || mode !== 'ring') return undefined;
    const sound = claimRingtone(ringId, TAB_ID);
    return startRingtone({ sound });
  }, [ringId, mode]);

  // A new ring starts fresh
  useEffect(() => {
    setMode('ring');
    setText('');
    setError('');
    setIsBusy(false);
  }, [ringId]);

  useEffect(() => {
    if (mode === 'message') inputRef.current?.focus({ preventScroll: true });
  }, [mode]);

  const drop = useCallback((id) => setRings((list) => list.filter((item) => item.id !== id)), []);

  const answer = async () => {
    if (!ring || isBusy) return;
    setIsBusy(true);
    try {
      await api.rings.answer(ring.id);
      drop(ring.id);
      const path = callPath(ring.chatId);
      navigate(`${path}${path.includes('?') ? '&' : '?'}ring=${encodeURIComponent(ring.id)}`);
    } catch {
      setError(t('ring.over'));
      setTimeout(() => drop(ring.id), 1500);
    } finally {
      setIsBusy(false);
    }
  };

  const decline = async () => {
    if (!ring || isBusy) return;
    drop(ring.id);
    api.rings.decline(ring.id).catch(() => {});
  };

  const sendMessage = async () => {
    const content = text.trim();
    if (!ring || !content || isBusy) return;
    setIsBusy(true);
    try {
      await api.rings.decline(ring.id, { replied: true });
      drop(ring.id);
      if (ring.chatId) {
        // Posted like a typed message (counts against limits as usual); the hunt picks it up live
        api.chats.sendMessage(ring.chatId, { content }, { onEvent: () => {} }).catch(() => {});
        navigate(`/chat/${encodeURIComponent(ring.chatId)}`);
      }
    } catch {
      setError(t('ring.over'));
      setTimeout(() => drop(ring.id), 1500);
    } finally {
      setIsBusy(false);
    }
  };

  useEffect(() => {
    if (!ring) return undefined;
    const onKey = (event) => {
      if (event.key === 'Escape') {
        if (mode === 'message') setMode('ring');
        else decline();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  });

  // Already on a call: don't cover it (the ring still ends as missed on the server)
  if (!ring || location.pathname === '/call') return null;
  const left = ringSecondsLeft(ring, now);

  return (
    <div className="ring" role="alertdialog" aria-modal="true" aria-labelledby="ring-title" aria-describedby="ring-reason">
      <div className="ring__card">
        <div className="ring__avatar">
          <Avatar size="lg" variant="full" state={mode === 'ring' ? 'speaking' : 'idle'} label={name} showStatus={false} />
          {mode === 'ring' && <span className="ring__pulse" aria-hidden="true" />}
        </div>
        <h2 id="ring-title" className="ring__title">{t('ring.calling', { name })}</h2>
        <p id="ring-reason" className="ring__reason">{ring.reason}</p>
        {left !== null && mode === 'ring' && <p className="ring__left" aria-live="off">{t('ring.secondsLeft', { count: left })}</p>}
        {error && <p className="ring__error" role="status">{error}</p>}

        {mode === 'ring' ? (
          <div className="ring__actions">
            <button type="button" className="ring__btn ring__btn--decline" onClick={decline} disabled={isBusy}>
              <span className="ring__btn-icon"><Icon name="phoneOff" size={24} /></span>
              <span>{t('ring.decline')}</span>
            </button>
            <button type="button" className="ring__btn ring__btn--message" onClick={() => setMode('message')} disabled={isBusy || !ring.chatId}>
              <span className="ring__btn-icon"><Icon name="chat" size={22} /></span>
              <span>{t('ring.message')}</span>
            </button>
            <button type="button" className="ring__btn ring__btn--answer" onClick={answer} disabled={isBusy} ref={(el) => { if (el && !el.dataset.autofocused) { el.dataset.autofocused = '1'; el.focus({ preventScroll: true }); } }}>
              <span className="ring__btn-icon"><Icon name="phone" size={24} /></span>
              <span>{t('ring.answer')}</span>
            </button>
          </div>
        ) : (
          <div className="ring__reply">
            <textarea
              ref={inputRef}
              className="ring__input"
              rows={3}
              maxLength={4000}
              value={text}
              placeholder={t('ring.messagePlaceholder')}
              aria-label={t('ring.messagePlaceholder')}
              onChange={(event) => setText(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Enter' && !event.shiftKey) {
                  event.preventDefault();
                  sendMessage();
                }
              }}
            />
            <div className="ring__reply-actions">
              <button type="button" className="ring__text-btn" onClick={() => setMode('ring')} disabled={isBusy}>{t('ring.back')}</button>
              <button type="button" className="ring__send" onClick={sendMessage} disabled={isBusy || !text.trim()}>{t('ring.send')}</button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
