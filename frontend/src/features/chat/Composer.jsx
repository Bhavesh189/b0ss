import { useEffect, useRef, useState } from 'react';
import Icon from '../../components/Icon';
import IconButton from '../../components/IconButton';
import Kbd from '../../components/Kbd';
import { FEATURES, LIMITS, SHORTCUTS } from '../../config/app';
import { useAuth } from '../../context/AuthContext';
import { useSettings } from '../../context/SettingsContext';
import { useCallNotice } from '../call/callNotice';
import { useHotkeys } from '../../hooks/useHotkeys';
import { useSpeechRecognition } from '../../hooks/useSpeechRecognition';
import { t } from '../../i18n';
import { useAttachments } from './useAttachments';
import './Composer.css';
import { shouldTypeIntoComposer } from './typeAnywhere';
import { ReplyPreview } from './ReplyQuote';
import { effectiveNonStop } from './huntEntry';

/*
  Message box. `draft` lets a parent drop text in (e.g. a home starter):
  pass a new object each time ({ text }) and the composer takes it and focuses.
  `replyTo` ({ messageId, role, snippet }) shows the "Replying to …" strip;
  × or Esc calls `onCancelReply`. The parent adds the quote to what it sends.
*/
export default function Composer({ onSend, onStop, isReplying = false, isBusy = false, initialText = '', autoFocus = false, draft, onDraftApplied, placeholder: customPlaceholder, showHint = true, className = '', replyTo = null, onCancelReply, huntScope = null }) {
  const { settings } = useSettings();

  const callNotice = useCallNotice();
  const [text, setText] = useState(initialText);
  const textareaRef = useRef(null);
  const fileInputRef = useRef(null);
  const attachments = useAttachments();

  const dictation = useSpeechRecognition({
    language: settings.replyLanguage,
    onText: (spoken) => setText((current) => (current ? `${current} ${spoken}` : spoken)),
  });

  // Non-stop hunt tri-state: null = untouched (the server defaults it
  // ON only for a genuine hunt command with verified scope/target
  // context, so the display mirrors that from the scope this client
  // has loaded — unknown scope never shows ON for "hack kar de"
  // alone); an explicit true/false from the toggle always wins,
  // including explicit off.
  const [nonStopChoice, setNonStopChoice] = useState(null);
  const nonStop = effectiveNonStop(nonStopChoice, text, huntScope);

  const isTooLong = text.length > LIMITS.messageMaxLength;
  // Sending never waits for the reply: while B0SS is replying, a new message
  // is folded into the running turn (useChat), so the user can keep typing.
  const canSend = text.trim().length > 0 && !isBusy && !attachments.isUploading && !isTooLong;

  useHotkeys([[SHORTCUTS.focusComposer, () => textareaRef.current?.focus({ preventScroll: true })]]);

  useEffect(() => {
    if (autoFocus && window.matchMedia('(hover: hover)').matches) textareaRef.current?.focus({ preventScroll: true });
  }, [autoFocus]);

  // Type anywhere: a printable key pressed outside any field lands in the
  // composer, keeping that first character at the caret.
  useEffect(() => {
    const onKeyDown = (event) => {
      const textarea = textareaRef.current;
      if (!shouldTypeIntoComposer(event, { composer: textarea })) return;
      event.preventDefault();
      textarea.focus({ preventScroll: true });
      const at = textarea.value.length;
      setText((current) => current + event.key);
      requestAnimationFrame(() => textarea.setSelectionRange(at + event.key.length, at + event.key.length));
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  useEffect(() => {
    if (!draft) return;
    setText(draft.text);
    const textarea = textareaRef.current;
    textarea?.focus({ preventScroll: true });
    // Caret at the end so the user can finish the sentence
    requestAnimationFrame(() => textarea?.setSelectionRange(draft.text.length, draft.text.length));
    // Consumed exactly once (Cycle 21): a remount never refills it.
    onDraftApplied?.(draft.seq);
  }, [draft, onDraftApplied]);

  // Starting a reply puts the caret in the box (not on touch screens: no surprise keyboard)
  useEffect(() => {
    if (replyTo && window.matchMedia('(hover: hover)').matches) textareaRef.current?.focus({ preventScroll: true });
  }, [replyTo]);

  // Esc cancels the reply, unless it is closing something else first (a menu, a dialog)
  useEffect(() => {
    if (!replyTo || !onCancelReply) return undefined;
    const onKeyDown = (event) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      if (document.querySelector('.reaction-picker, [role="dialog"], [role="menu"]')) return;
      onCancelReply();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [replyTo, onCancelReply]);

  // Grow with the content up to a max height, then scroll
  useEffect(() => {
    const textarea = textareaRef.current;
    if (!textarea) return;
    textarea.style.height = 'auto';
    textarea.style.height = `${Math.min(textarea.scrollHeight, LIMITS.composerMaxHeight)}px`;
  }, [text]);

  const submit = () => {
    if (!canSend) return;
    onSend({ content: text.trim(), attachments: attachments.uploaded, ...(nonStopChoice !== null ? { nonStop: nonStopChoice } : {}) });
    setText('');
    attachments.clear();
    if (dictation.isListening) dictation.stop();
  };

  const handleKeyDown = (event) => {
    // Enter sends, Shift+Enter adds a line. Ignore Enter while an IME is composing.
    if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault();
      submit();
    }
  };

  const handlePaste = (event) => {
    if (event.clipboardData.files.length) attachments.add(event.clipboardData.files);
  };

  const placeholder = dictation.isListening ? t('chat.listening') : customPlaceholder ?? t('chat.placeholder', { name: settings.assistantName });

  // Message gate: the free message (or the balance) is used, so recharging is the way on
  // Out of recharge: the input stays. A message still goes into the chat and
  // B0SS answers it there with the predefined text + the Wallet card (no banner).

  return (
    <div className={`composer ${className}`}>
      {callNotice && (
        <p className="composer__notice" role="status">
          {callNotice}
        </p>
      )}
      <div
        className={`composer__box ${dictation.isListening ? 'composer__box--dictating' : ''}`}
        onDragOver={(event) => event.preventDefault()}
        onDrop={(event) => {
          event.preventDefault();
          attachments.add(event.dataTransfer.files);
        }}
      >
        <ReplyPreview replyTo={replyTo} assistantName={settings.assistantName} onCancel={onCancelReply} />

        {attachments.items.length > 0 && (
          <ul className="composer__attachments">
            {attachments.items.map((item) => (
              <li key={item.key} className={`composer__chip ${item.error ? 'composer__chip--error' : ''}`}>
                <Icon name={item.error ? 'alert' : 'file'} size={14} />
                <span className="composer__chip-name">{item.name}</span>
                {!item.file && !item.error && (
                  <span className="composer__chip-progress" aria-label={t('chat.uploading')}>
                    {Math.round(item.progress * 100)}%
                  </span>
                )}
                <button onClick={() => attachments.remove(item.key)} aria-label={t('chat.removeAttachment', { name: item.name })}>
                  <Icon name="close" size={12} />
                </button>
              </li>
            ))}
          </ul>
        )}

        <label htmlFor="composer-input" className="visually-hidden">
          {t('chat.placeholder', { name: settings.assistantName })}
        </label>
        <textarea
          id="composer-input"
          ref={textareaRef}
          className="composer__input"
          rows={1}
          placeholder={placeholder}
          value={text}
          onChange={(event) => setText(event.target.value)}
          onKeyDown={handleKeyDown}
          onPaste={handlePaste}
          aria-invalid={isTooLong || undefined}
        />

        <div className="composer__toolbar">
          <div className="composer__tools">
            <IconButton icon="paperclip" size={16} className="composer__attach" label={t('chat.attach')} onClick={() => fileInputRef.current?.click()} />
            <input
              ref={fileInputRef}
              type="file"
              multiple
              hidden
              onChange={(event) => {
                attachments.add(event.target.files);
                event.target.value = '';
              }}
            />
          </div>

          <div className="composer__send-area">
            {isTooLong && <span className="composer__counter">{t('chat.tooLong', { max: LIMITS.messageMaxLength })}</span>}
            {isReplying && (
              <button className="composer__send composer__send--stop" onClick={onStop} aria-label={t('chat.stop')} title={t('chat.stop')}>
                <Icon name="stop" size={14} strokeWidth={2.4} />
              </button>
            )}
            {/* Mic on the right for speaking a message; Send appears next to it only once there is text */}
            <IconButton
              className="composer__mic"
              icon="mic"
              label={dictation.isSupported ? t('chat.dictate') : t('chat.dictationUnsupported')}
              isActive={dictation.isListening}
              aria-pressed={dictation.isListening}
              disabled={!FEATURES.dictation || !dictation.isSupported}
              onClick={dictation.toggle}
            />
            {text.trim() && (
              <button className="composer__send composer__send--in" onClick={submit} disabled={!canSend} aria-label={t('chat.send')} title={t('chat.send')}>
                <Icon name="send" size={18} strokeWidth={2.2} />
              </button>
            )}
          </div>
        </div>
      </div>

      {/* One quiet footer row below the box: non-stop left, disclaimer right.
          The input row (attach / mic / send) is untouched on PC and phone. */}
      <div className="composer__footer">
      {/* Whole row is the switch: tapping the words works too, not just the pill */}
      <div className="composer__nonstop">
        <button
          type="button"
          role="switch"
          aria-checked={nonStop}
          className="composer__nonstop-btn"
          title={t('chat.nonStopHint')}
          onClick={() => setNonStopChoice(!nonStop)}
        >
          <span className={`composer__switch${nonStop ? ' composer__switch--on' : ''}`} aria-hidden="true">
            <span className="composer__switch-knob" />
          </span>
          <span className="composer__nonstop-label">{t('chat.nonStop')}</span>
        </button>
      </div>
      {showHint && (
      <p className="composer__hint">
        {t('chat.disclaimer', { name: settings.assistantName })}
        <span className="composer__shortcut">
          <Kbd>Enter</Kbd> {t('chat.hintSend')} · <Kbd>Shift+Enter</Kbd> {t('chat.hintNewLine')}
        </span>
      </p>
      )}
      </div>
    </div>
  );
}
