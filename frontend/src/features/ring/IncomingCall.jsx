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
  const dropTimer = useRef(null);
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
    // Already on a call: the ringtone would play over the live call (the
    // UI below returns null on /call, but this effect had no such check).
    if (!ringId || mode !== 'ring' || location.pathname === '/call') return undefined;
    const sound = claimRingtone(ringId, TAB_ID);
    return startRingtone({ sound });
  }, [ringId, mode, location.pathname]);

  // A new ring starts fresh
  useEffect(() => {
    setMode('ring');
    setText('');
    setError('');
    setIsBusy(false);
  }, [ringId]);

  useEffect(() => {
    if (mode === 'message') inputRef.current?.focus();
  }, [mode]);

  const drop = useCallback((id) => setRings((list) => list.filter((item) => item.id !== id)), []);
  // The 1.5 s "show the error, then drop the ring" delay, tracked so it
  // never fires after unmount or after a new ring arrived.
  const scheduleDrop = useCallback(
    (id) => {
      clearTimeout(dropTimer.current);
      dropTimer.current = setTimeout(() => drop(id), 1500);
    },
    [drop],
  );
  useEffect(() => () => clearTimeout(dropTimer.current), []);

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
      scheduleDrop(ring.id);
    } finally {
      setIsBusy(false);
    }
  };

  const decline = async () => {
    if (!ring || isBusy) return;
    setIsBusy(true);
    try {
      await api.rings.decline(ring.id);
      drop(ring.id);
    } catch (err) {
      // Already over on the server: just drop it. Any other failure means
      // the server is still ringing — keep the ring on screen with an
      // error instead of looking declined while other tabs keep ringing.
      if (err?.code === 'call_over' || err?.status === 409) drop(ring.id);
      else setError(t('ring.over'));
    } finally {
      setIsBusy(false);
    }
  };

  const sendMessage = async () => {
    const content = text.trim();
    if (!ring || !content || isBusy) return;
    setIsBusy(true);
    try {
      await api.rings.decline(ring.id, { replied: true });
    } catch (err) {
      // Already declined / over: the reply can still be sent. Any other
      // failure keeps the ring on screen with the error, so the text is
      // not lost and the user can retry.
      if (err?.code !== 'call_over' && err?.status !== 409) {
        setError(t('ring.over'));
        setIsBusy(false);
        return;
      }
    }
    if (!ring.chatId) {
      drop(ring.id);
      setIsBusy(false);
      return;
    }
    try {
      // Posted like a typed message (counts against limits as usual); the hunt picks it up live
      await api.chats.sendMessage(ring.chatId, { content }, { onEvent: () => {} });
      drop(ring.id);
      navigate(`/chat/${encodeURIComponent(ring.chatId)}`);
    } catch {
      // The message never sent: stay with the error instead of navigating
      // away as if it had — the text is kept and the user can retry.
      setError(t('ring.over'));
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
            <button type="button" className="ring__btn ring__btn--answer" onClick={answer} disabled={isBusy} autoFocus>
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
