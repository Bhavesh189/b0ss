/*
  CallScreen
  ---------------------------------------------------------------------------
  A voice call with B0SS. Opened from a hunt (/call?chat=<id>) it is the SAME
  conversation: that hunt slides from the centre of the screen to the side
  as the call starts, the avatar grows in beside it, and every spoken turn
  is saved into the hunt. Ending the call slides the hunt back to the centre
  and returns to it.

  In the side chat the user's words appear live as they talk, and B0SS's
  reply types itself out in step with its voice. No headings, no labels:
  just the conversation.
*/
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import Button from '../../components/Button';
import Icon from '../../components/Icon';
import { ROUTES } from '../../config/app';
import { useAuth } from '../../context/AuthContext';
import { useSettings } from '../../context/SettingsContext';
import RechargeCard from '../recharge/RechargeCard';
import SecureCard from '../cards/SecureCard';
import { useCallVoice, useVoices } from '../../hooks/useVoices';
import { useStickToBottom } from '../../hooks/useStickToBottom';
import { t } from '../../i18n';
import { formatDuration } from '../../utils/date';
import Avatar from '../avatar';
import UserAvatar from '../../components/Avatar';
import MessageList from '../chat/MessageList';
import { useChat } from '../chat/useChat';
import { markRevealed } from '../chat/typewriter';
import { useCallSession } from './useCallSession';
import { setCallNotice } from './callNotice';
import Waveform from './Waveform';
import CallVoicePicker from './CallVoicePicker';
import { liveLineOrder, showLiveTurn } from './liveTurn';
import { splitCallLines } from './callLineVisibility';
import { fallbackShownChars } from './speechSync';
import { OutputPicker, ProximityShield, useCallDevice } from './CallDeviceControls';
import './CallScreen.css';

// Call phases the avatar can show directly; anything else (connecting, ended) is idle
const AVATAR_STATE = Object.assign(Object.create(null), { speaking: 'speaking', listening: 'listening', thinking: 'thinking' });
const MOVE_MS = 520;

const prefersReducedMotion = () => typeof window !== 'undefined' && Boolean(window.matchMedia?.('(prefers-reduced-motion: reduce)').matches);

export default function CallScreen() {
  const navigate = useNavigate();
  const [params] = useSearchParams();
  const chatId = params.get('chat') || null;
  const ringId = params.get('ring') || null; // answered B0SS's incoming call: it speaks first
  const { settings, isLoaded } = useSettings();
  const { user, needsRecharge, rechargeNotice } = useAuth();
  // A failed connect retries by remounting ActiveCall (fresh socket) — the
  // user never has to leave the call screen to try again. This hook MUST
  // stay above the conditional returns below: isLoaded / blocked /
  // needsRecharge flip while the screen is mounted (settings load, balance
  // runs out mid-call), and a hook after those returns changes the hook
  // count between renders and crashes the screen.
  const [attempt, setAttempt] = useState(0);

  // Wait for settings so we connect with the user's chosen voice
  if (!isLoaded) {
    return (
      <div className="call-screen">
        <div className="call-screen__stage">
          <Avatar size="lg" variant="full" state="thinking" label={t('call.connecting')} showStatus={false} />
          <p className="call-screen__status">{t('call.connecting')}</p>
        </div>
      </div>
    );
  }

  // Blocked account: no call until an admin restores it. The restore request
  // is already with Support; the notice in chat says the same.
  if (user?.blocked) {
    return (
      <div className="call-screen call-screen--gate">
        <header className="call-screen__header">
          <button className="call-screen__minimize" onClick={() => leaveCall(navigate, chatId)} aria-label={t('call.back')}>
            <Icon name="close" />
          </button>
          <div className="call-screen__meta">
            <span className="call-screen__name">{settings.assistantName}</span>
          </div>
          <span />
        </header>
        <div className="call-screen__stage">
          <Avatar size="lg" variant="full" name={settings.assistantName} state="idle" label={t('gate.blockedTitle')} />
          <p className="call-screen__status">{t('gate.blockedBody')}</p>
        </div>
        <footer className="call-screen__controls">
          <button className="call-screen__end" onClick={() => leaveCall(navigate, chatId)} aria-label={t('call.end')}>
            <Icon name="phone" size={26} strokeWidth={2} />
          </button>
        </footer>
      </div>
    );
  }

  // Message gate: the free message (or balance) is used, so no call until the wallet
  // is recharged. Once it is, the gate flips and ActiveCall mounts (and connects) fresh.
  if (needsRecharge) return <RechargeCall assistantName={settings.assistantName} navigate={navigate} notice={rechargeNotice} chatId={chatId} />;

  return <ActiveCall key={attempt} voiceId={settings.voiceId} language={settings.replyLanguage} assistantName={settings.assistantName} navigate={navigate} chatId={chatId} ringId={ringId} onRetry={() => setAttempt((n) => n + 1)} />;
}

/** Back to the hunt the call came from (or wherever it was opened). */
const leaveCall = (navigate, chatId) => {
  if (chatId) navigate(ROUTES.chat(chatId), { replace: true });
  else if (window.history.state?.idx > 0) navigate(-1);
  else navigate(ROUTES.home);
};

function RechargeCall({ assistantName, navigate, notice, chatId }) {
  const leave = () => leaveCall(navigate, chatId);
  return (
    <div className="call-screen call-screen--gate">
      <header className="call-screen__header">
        <button className="call-screen__minimize" onClick={leave} aria-label={t('call.back')}>
          <Icon name="close" />
        </button>
        <div className="call-screen__meta">
          <span className="call-screen__name">{assistantName}</span>
        </div>
        <span />
      </header>
      <div className="call-screen__stage">
        <Avatar size="lg" variant="full" name={assistantName} state="idle" label={t('recharge.cta')} />
        <RechargeCard className="call-screen__gate" notice={notice} />
      </div>
      <footer className="call-screen__controls">
        <button className="call-screen__end" onClick={leave} aria-label={t('call.end')}>
          <Icon name="phone" size={26} strokeWidth={2} />
        </button>
      </footer>
    </div>
  );
}

/**
 * The hunt flies from the centre (where it sat on the hunt screen) to its
 * place beside the avatar, and back again when the call ends. FLIP with the
 * Web Animations API; reduced motion skips it.
 */
function useCallMotion() {
  const chatRef = useRef(null);
  const stageRef = useRef(null);

  // Transform that puts the side chat back where the hunt was: centred, near the top
  const centreTransform = () => {
    const node = chatRef.current;
    if (!node) return null;
    const rect = node.getBoundingClientRect();
    if (!rect.width || !rect.height) return null;
    const vw = window.innerWidth;
    const width = Math.min(vw - 32, 760);
    const scale = Math.max(1, Math.min(width / rect.width, 1.6));
    const dx = (vw - width) / 2 - rect.left;
    const dy = 64 - rect.top;
    return `translate(${Math.round(dx)}px, ${Math.round(dy)}px) scale(${scale.toFixed(3)})`;
  };

  useLayoutEffect(() => {
    if (prefersReducedMotion()) return;
    const from = centreTransform();
    if (from && chatRef.current?.animate) {
      chatRef.current.animate([{ transform: from, opacity: 0.85 }, { transform: 'none', opacity: 1 }], { duration: MOVE_MS, easing: 'cubic-bezier(.2,.8,.2,1)' });
    }
    stageRef.current?.animate?.([{ transform: 'scale(0.72)', opacity: 0 }, { transform: 'none', opacity: 1 }], { duration: MOVE_MS, delay: 80, easing: 'cubic-bezier(.2,.8,.2,1)', fill: 'backwards' });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /** Plays the way back to the centre, then calls done(). */
  const flyBack = useCallback((done) => {
    const to = prefersReducedMotion() ? null : centreTransform();
    if (!to || !chatRef.current?.animate) {
      done();
      return;
    }
    stageRef.current?.animate?.([{ opacity: 1 }, { transform: 'scale(0.8)', opacity: 0 }], { duration: MOVE_MS * 0.6, fill: 'forwards' });
    const animation = chatRef.current.animate([{ transform: 'none' }, { transform: to }], { duration: MOVE_MS, easing: 'cubic-bezier(.4,0,.2,1)', fill: 'forwards' });
    let finished = false;
    const finish = () => {
      if (finished) return;
      finished = true;
      done();
    };
    animation.onfinish = finish;
    animation.oncancel = finish;
    setTimeout(finish, MOVE_MS + 200); // never get stuck on the call screen
  }, []);

  return { chatRef, stageRef, flyBack };
}

function ActiveCall({ voiceId, language, assistantName, navigate, chatId, ringId, onRetry }) {
  const call = useCallSession({ voiceId, chatId, language, ringId });
  const voices = useVoices();
  // The voice this call speaks with (the user's pick, else B0SS's default male voice)
  const { voice } = useCallVoice(voices.items, voiceId, language);
  const { markNeedsRecharge } = useAuth();
  const { chatRef, stageRef, flyBack } = useCallMotion();
  const leavingRef = useRef(false);

  // The free message / balance ran out during the call: switch to the recharge card
  useEffect(() => {
    if (call.errorCode === 'recharge_required') markNeedsRecharge(call.errorDetails ?? null);
  }, [call.errorCode, call.errorDetails, markNeedsRecharge]);

  const isListening = call.phase === 'listening' && !call.isMuted;
  // Screen stays on during the call; black-out near the ear where the browser can tell
  const device = useCallDevice(!['connecting', 'ended', 'failed'].includes(call.phase));
  // Before launch there is no voice server; say so calmly instead of "failed"
  const isNotLive = call.errorCode === 'not_live';
  const statusText = isNotLive
    ? t('errors.notLive')
    : call.isMuted && !['ended', 'failed'].includes(call.phase)
      ? t('call.muted')
      : t(`call.${call.phase}`);

  // Slide the hunt back to the centre, then return to it
  const leave = useCallback(() => {
    if (leavingRef.current) return;
    leavingRef.current = true;
    // Started from home: return to the hunt the call created (if anyone spoke)
    flyBack(() => leaveCall(navigate, chatId || call.createdChatId));
  }, [flyBack, navigate, chatId, call.createdChatId]);

  // B0SS ended the call because you asked it to ("call kaat de"): leave like the End button
  useEffect(() => {
    if (!call.endedByAgent) return;
    if (call.endedByAgent === 'idle') setCallNotice(t('call.endedIdle'));
    leave();
  }, [call.endedByAgent, leave]);

  const hangUp = () => {
    call.endCall();
    leave();
  };

  return (
    <div className={`call-screen call-screen--${isNotLive ? 'standby' : call.phase}`}>
      <ProximityShield isNear={device.isNear} />
      <header className="call-screen__header">
        <button className="call-screen__minimize" onClick={leave} aria-label={t('call.back')}>
          <Icon name="close" />
        </button>
        <div className="call-screen__meta">
          <span className="call-screen__name">{assistantName}</span>
          <span className="call-screen__timer">{call.phase === 'connecting' ? t('call.connecting') : formatDuration(call.seconds)}</span>
          {call.isHeld && <span className="call-screen__hold">{t('call.hold')}</span>}
        </div>
        <CallVoicePicker items={voices.items} liveVoice={voice} language={language} onHoldListening={call.holdListening} />
      </header>

      <div className="call-screen__body">
        <div className="call-screen__left">
          <div className="call-screen__stage" ref={stageRef}>
            {/* The one place the avatar is shown large */}
            <Avatar
              size="lg"
              variant="full"
              name={assistantName}
              state={call.activity?.state ?? AVATAR_STATE[call.phase] ?? 'idle'}
              label={call.activity?.label ?? statusText}
              followWork
            />
            <Waveform isActive={isListening} />

            {(call.errorCode === 'mic_blocked' || call.errorCode === 'no_speech_input') && (
              <div className="call-screen__error" role="alert">
                <Icon name="alert" size={16} />
                <span>{call.errorCode === 'mic_blocked' ? t('call.micBlocked') : t('call.noSpeechInput')}</span>
              </div>
            )}
            {call.phase === 'failed' && (
              <>
                <div className="call-screen__error" role="alert">
                  <Icon name="alert" size={16} />
                  <span>
                    {t('call.failed')}
                    {call.errorCode ? ` (${call.errorCode})` : ''}
                  </span>
                </div>
                <Button variant="secondary" onClick={onRetry}>
                  {t('call.retry')}
                </Button>
                <Button variant="secondary" onClick={leave}>
                  {t('call.back')}
                </Button>
              </>
            )}
            {!call.isSpeakerOn && !['ended', 'failed'].includes(call.phase) && (
              <div className="call-screen__error call-screen__speaker-off" role="status">
                <Icon name="speakerOff" size={16} />
                <span>{t('call.speakerOffNotice')}</span>
              </div>
            )}
          </div>

          <footer className="call-screen__controls">
            <CallControl
              icon={call.isMuted ? 'micOff' : 'mic'}
              label={call.isMuted ? t('call.unmute') : t('call.mute')}
              isActive={call.isMuted}
              onClick={call.toggleMute}
            />
            <button className="call-screen__end" onClick={hangUp} aria-label={t('call.end')}>
              <Icon name="phone" size={26} strokeWidth={2} />
            </button>
            <CallControl
              icon={call.isSpeakerOn ? 'speaker' : 'speakerOff'}
              label={call.isSpeakerOn ? t('call.speakerOn') : t('call.speakerOff')}
              isActive={!call.isSpeakerOn}
              onClick={call.toggleSpeaker}
            />
          </footer>
          <OutputPicker value={call.outputId} onChange={call.setOutput} />

          {/* Connect / Secure Vault cards float in their own slot above the
              controls: they never push the avatar or the chat (no layout shift) */}
          {call.cards.length > 0 && (
            <div className="call-cards" aria-label={t('secureCards.onScreen')}>
              {call.cards.map((card) => (
                <SecureCard key={card.approvalId} card={card} compact onResolved={() => call.dropCard(card.approvalId)} />
              ))}
            </div>
          )}
        </div>

        {/* The conversation itself, beside the avatar: no heading, just the words */}
        <section className="call-chat" ref={chatRef} aria-label={t('call.chatLabel')}>
          {chatId ? <HuntOnCall chatId={chatId} call={call} assistantName={assistantName} /> : <CallLines lines={call.transcript} call={call} assistantName={assistantName} />}
        </section>
      </div>
    </div>
  );
}

const typingLine = (call) => (call.speech && !call.speech.done ? { text: call.speech.text, lineId: call.speech.lineId ?? null, wallAt: call.speech.wallAt ?? null } : null);

/** The running hunt, live (same messages as the hunt screen), plus what is being said now. */
function HuntOnCall({ chatId, call, assistantName }) {
  const chat = useChat(chatId);
  // While the current line types, only ITS saved copy is hidden (the live
  // line at the end shows it). Earlier replies — live-typed or identical —
  // stay visible; hiding every live-typed/prefix match made previous
  // replies vanish for the whole next turn (see callLineVisibility.js).
  // Saved lines split around the live line's true slot: a next message
  // saved while this reply is still held on screen goes below it, not
  // above it (splitCallLines). `messages` (copy removed) still feeds the
  // live-turn saved-copy check.
  const { before, after } = splitCallLines(chat.messages, typingLine(call));
  const messages = [...before, ...after];
  // A reply B0SS already typed live on this call never animates again from
  // its saved copy: the saved full reply is the same reply, not a new one
  // (the live line marked only its first sentence as revealed, so the
  // typewriter would otherwise type the whole reply a second time). Any
  // live-typed message is stilled, not only the last one — a saved copy can
  // arrive after the next turn already started.
  const still = (list) => list.map((m) => (m.role === 'assistant' && call.wasLiveTyped?.(m.content, m.lineId) ? { ...m, animate: false } : m));
  const live = liveLines(call, assistantName, messages);
  const last = messages.at(-1);
  const { containerRef } = useStickToBottom(`${messages.length}:${last?.content?.length ?? 0}:${live.key}`);
  const listProps = {
    onEdit: chat.editAndResend,
    onRegenerate: chat.regenerate,
    onDelete: chat.deleteMessage,
    onFeedback: chat.setFeedback,
    onReact: chat.setReaction,
  };

  return (
    <div className="call-chat__scroll" ref={containerRef}>
      {chat.status === 'ready' && (
        <MessageList messages={still(before)} isReplying={after.length ? false : chat.isReplying} hasEarlier={chat.hasEarlier} onLoadEarlier={chat.loadEarlier} {...listProps} />
      )}
      {live.nodes}
      {chat.status === 'ready' && after.length > 0 && (
        <MessageList messages={still(after)} isReplying={chat.isReplying} showDaySeparators={false} {...listProps} />
      )}
    </div>
  );
}

/** A call without a hunt: just this call's lines. */
function CallLines({ lines, call, assistantName }) {
  // The live line's own transcript copy stays hidden while it types;
  // an identical earlier line is a different reply and stays visible.
  const { before, after } = splitCallLines(lines, typingLine(call));
  const live = liveLines(call, assistantName, [...before, ...after]);
  const { containerRef } = useStickToBottom(`${before.length + after.length}:${live.key}`);
  const renderLines = (list) =>
    list.length > 0 && (
      <ol className="call-lines">
        {list.map((line) =>
          line.role === 'user' ? (
            <li key={line.id} className="call-lines__bubble">
              <UserBubble text={line.text} status="sent" />
            </li>
          ) : (
            <CallLine key={line.id} role={line.role} who={assistantName} text={line.text} />
          ),
        )}
      </ol>
    );
  return (
    <div className="call-chat__scroll" ref={containerRef}>
      {renderLines(before)}
      {live.nodes}
      {renderLines(after)}
    </div>
  );
}

/**
 * What is being said right now, at the end of the chat, in chronological
 * order (liveLineOrder): the user's own words as their message bubble
 * (faded while talking, solid once sent, gone when the saved copy is in
 * the list) and B0SS's reply typing out with its voice.
 * @param shown  the messages / lines already drawn above (to spot the saved copy)
 */
function liveLines(call, assistantName, shown = []) {
  const turn = showLiveTurn(call.liveTurn, shown) ? call.liveTurn : null;
  const speech = call.speech && !call.speech.done ? call.speech : null;
  // Chronological, oldest at the top: the turn B0SS is answering sits above
  // its reply, but a NEW utterance (while the previous reply is still in
  // its end-grace hold) goes below that reply — never above it.
  const turnNode = turn && (
    <li key="live-turn" className="call-lines__bubble">
      <UserBubble text={turn.text} status={turn.status} />
    </li>
  );
  const speechNode = speech && <TypedLine key={speech.lineId ?? 'live-line'} speech={speech} who={assistantName} />;
  const byKey = { turn: turnNode, speech: speechNode };
  const nodes = (turn || speech) && (
    <ol className="call-lines call-lines--live" aria-live="polite">
      {liveLineOrder(turn, speech).map((key) => byKey[key])}
    </ol>
  );
  return { nodes, key: `${turn?.status ?? ''}:${turn?.text ?? ''}|${speech?.text ?? ''}|${speech?.tick ?? ''}` };
}

/**
 * The user's words on a call, drawn exactly like their chat message (same
 * classes as MessageBubble's user message, same avatar). status:
 * 'listening' (faded "Listening…"), 'speaking' (faded, growing), 'sent' (solid).
 */
function UserBubble({ text, status }) {
  const { user } = useAuth();
  const isLive = status !== 'sent';
  return (
    <div className={`message message--user message--first message--last message--call-live message--call-${status}`} aria-busy={isLive || undefined}>
      <UserAvatar className="message__user-avatar" name={user?.name} src={user?.avatarUrl} size={26} />
      <div className="message__stack">
        <div className="message__bubble-wrap">
          <div className="message__bubble">
            {status === 'listening' ? (
              <span className="call-listening">
                {t('call.listeningBubble')}
                <span className="call-listening__dots" aria-hidden="true">
                  <span />
                  <span />
                  <span />
                </span>
              </span>
            ) : (
              text
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

function CallLine({ role, who, text, isPartial = false }) {
  return (
    <li className={`call-line call-line--${role === 'user' ? 'user' : 'assistant'} ${isPartial ? 'call-line--partial' : ''}`}>
      <span className="call-line__who">{who}</span>
      <p className="call-line__text">{text}</p>
    </li>
  );
}

/**
 * B0SS's reply typing itself out in step with its voice: each word appears
 * as it is spoken (speech boundary events, else estimated word timing; see
 * speechSync.js). The sync object is updated by useCallSession; this just
 * reads it every frame.
 */
function TypedLine({ speech, who }) {
  // A line that comes back (its second caption revives it after the first
  // sentence) resumes from the words already shown — the sync object
  // remembers them — instead of restarting at 0 and typing the reply again.
  const [shown, setShown] = useState(() => (prefersReducedMotion() ? speech.text.length : speech.sync?.shownAt?.(performance.now()) ?? 0));
  // Typed live with the voice: its saved copy in the chat must not type again
  useEffect(() => {
    markRevealed({ text: speech.text });
  }, [speech.text]);
  useEffect(() => {
    if (prefersReducedMotion()) {
      setShown(speech.text.length);
      return undefined;
    }
    if (speech.held) {
      setShown(0); // waiting for the voice: nothing yet (never the whole reply first)
      return undefined;
    }
    let frame = 0;
    const tick = () => {
      const now = performance.now();
      // Not spoken (voice failed): one quick typewriter pass
      const next = speech.fallback
        ? fallbackShownChars(speech.text, now - speech.fallback.at, speech.fallback.ms) // word by word, never characters
        : speech.sync.shownAt(now);
      setShown((current) => (current === next ? current : next));
      frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [speech]);

  const { text } = speech;
  if (speech.held) {
    // The reply has arrived but the voice hasn't started: a quiet "…" until it does
    return (
      <li className="call-line call-line--assistant call-line--typing call-line--held">
        <span className="call-line__who">{who}</span>
        <p className="call-line__text">
          <span className="call-listening__dots" aria-hidden="true">
            <span />
            <span />
            <span />
          </span>
        </p>
      </li>
    );
  }
  return (
    <li className="call-line call-line--assistant call-line--typing">
      <span className="call-line__who">{who}</span>
      <p className="call-line__text">
        <span>{text.slice(0, shown)}</span>
        <span className="call-line__caret" aria-hidden="true" />
        {/* the rest keeps its space, so the bubble doesn't grow line by line */}
        <span className="call-line__rest" aria-hidden="true">
          {text.slice(shown)}
        </span>
      </p>
    </li>
  );
}

function CallControl({ icon, label, isActive, onClick }) {
  return (
    <button className={`call-screen__control ${isActive ? 'call-screen__control--active' : ''}`} onClick={onClick} aria-pressed={isActive}>
      <span className="call-screen__control-icon">
        <Icon name={icon} size={22} />
      </span>
      <span className="call-screen__control-label">{label}</span>
    </button>
  );
}
