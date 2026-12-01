import { useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import Icon from '../../components/Icon';
import { useSettings } from '../../context/SettingsContext';
import './Composer.css';

const MAX_TEXTAREA_HEIGHT = 200;

export default function Composer({ onSend, onStop, isReplying }) {
  const { settings } = useSettings();
  const [text, setText] = useState('');
  const [attachments, setAttachments] = useState([]);
  const [isDictating, setIsDictating] = useState(false);
  const textareaRef = useRef(null);
  const fileInputRef = useRef(null);

  const canSend = text.trim().length > 0 && !isReplying;

  const resizeTextarea = () => {
    const textarea = textareaRef.current;
    if (!textarea) return;
    textarea.style.height = 'auto';
    textarea.style.height = `${Math.min(textarea.scrollHeight, MAX_TEXTAREA_HEIGHT)}px`;
  };

  const submit = () => {
    if (!canSend) return;
    onSend(text);
    setText('');
    setAttachments([]);
    requestAnimationFrame(resizeTextarea);
  };

  const handleKeyDown = (event) => {
    // Enter sends, Shift+Enter adds a new line
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault();
      submit();
    }
  };

  const handleFiles = (event) => {
    const files = Array.from(event.target.files ?? []);
    setAttachments((current) => [...current, ...files.map((file) => file.name)]);
    event.target.value = '';
  };

  const removeAttachment = (name) =>
    setAttachments((current) => current.filter((item) => item !== name));

  return (
    <div className="composer">
      <div className={`composer__box ${isDictating ? 'composer__box--dictating' : ''}`}>
        {attachments.length > 0 && (
          <ul className="composer__attachments">
            {attachments.map((name) => (
              <li key={name} className="composer__chip">
                <Icon name="file" size={14} />
                <span>{name}</span>
                <button onClick={() => removeAttachment(name)} aria-label={`Remove ${name}`}>
                  <Icon name="close" size={13} />
                </button>
              </li>
            ))}
          </ul>
        )}

        <label htmlFor="composer-input" className="visually-hidden">
          Message {settings.assistantName}
        </label>
        <textarea
          id="composer-input"
          ref={textareaRef}
          className="composer__input"
          rows={1}
          placeholder={isDictating ? 'Listening…' : `Message ${settings.assistantName}`}
          value={text}
          onChange={(event) => {
            setText(event.target.value);
            resizeTextarea();
          }}
          onKeyDown={handleKeyDown}
        />

        <div className="composer__toolbar">
          <div className="composer__tools">
            <button
              className="composer__icon-button"
              onClick={() => fileInputRef.current?.click()}
              aria-label="Attach a file"
            >
              <Icon name="paperclip" size={19} />
            </button>
            <input ref={fileInputRef} type="file" multiple hidden onChange={handleFiles} />

            <button
              className={`composer__icon-button ${isDictating ? 'composer__icon-button--active' : ''}`}
              onClick={() => setIsDictating((value) => !value)}
              aria-pressed={isDictating}
              aria-label="Dictate"
            >
              <Icon name="mic" size={19} />
            </button>

            <Link to="/call" className="composer__icon-button" aria-label="Start voice call">
              <Icon name="phone" size={18} />
            </Link>
          </div>

          {isReplying ? (
            <button className="composer__send" onClick={onStop} aria-label="Stop reply">
              <Icon name="stop" size={16} />
            </button>
          ) : (
            <button
              className="composer__send"
              onClick={submit}
              disabled={!canSend}
              aria-label="Send message"
            >
              <Icon name="send" size={18} strokeWidth={2.2} />
            </button>
          )}
        </div>
      </div>
      <p className="composer__hint">
        {settings.assistantName} can make mistakes. Check important info.
      </p>
    </div>
  );
}
