import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import Icon from '../components/Icon';
import Kbd from '../components/Kbd';
import { FEATURES, NAV_ITEMS, ROUTES, SHORTCUTS } from '../config/app';
import { useChats } from '../context/ChatsContext';
import { useSettings } from '../context/SettingsContext';
import { shortcutLabel } from '../hooks/useHotkeys';
import { t } from '../i18n';
import './CommandPalette.css';

const MAX_CHAT_RESULTS = 8;

/*
  Ctrl/Cmd+K: quick actions, pages and recent chats, filtered as you type.
  Follows the ARIA combobox pattern: focus stays in the input and the
  highlighted option is announced through aria-activedescendant.
*/
export default function CommandPalette({ isOpen, onClose }) {
  const dialogRef = useRef(null);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog?.showModal) return;
    if (isOpen && !dialog.open) {
      dialog.showModal();
      dialog.querySelector('input')?.focus();
    }
    if (!isOpen && dialog.open) dialog.close();
  }, [isOpen]);

  return (
    <dialog
      ref={dialogRef}
      className="palette"
      aria-label={t('palette.label')}
      onClose={onClose}
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
      onClick={(event) => event.target === dialogRef.current && onClose()}
    >
      {isOpen && <PaletteBody onClose={onClose} />}
    </dialog>
  );
}

function PaletteBody({ onClose }) {
  const navigate = useNavigate();
  const chats = useChats();
  const { toggleTheme } = useSettings();
  const [query, setQuery] = useState('');
  const [activeIndex, setActiveIndex] = useState(0);
  const listId = useId();
  const listRef = useRef(null);

  const groups = useMemo(() => {
    const go = (to) => () => navigate(to);
    const actions = [
      { id: 'new-chat', label: t('nav.newChat'), icon: 'plus', run: go(ROUTES.home), shortcut: SHORTCUTS.newChat },
      FEATURES.voiceCall && { id: 'call', label: t('nav.startCall'), icon: 'phone', run: go(ROUTES.call) },
      { id: 'theme', label: t('palette.toggleTheme'), icon: 'sun', run: toggleTheme },
    ].filter(Boolean);
    const pages = [...NAV_ITEMS.slice(1), { to: ROUTES.settings, labelKey: 'nav.settings', icon: 'settings' }].map((item) => ({
      id: `page-${item.to}`,
      label: t(item.labelKey),
      icon: item.icon,
      run: go(item.to),
    }));
    const chatItems = chats.items.map((chat) => ({
      id: `chat-${chat.id}`,
      label: chat.title || t('chat.untitled'),
      icon: 'chat',
      run: go(ROUTES.chat(chat.id)),
    }));

    const needle = query.trim().toLowerCase();
    const filter = (items) => (needle ? items.filter((item) => item.label.toLowerCase().includes(needle)) : items);

    return [
      { label: t('palette.groupActions'), items: filter(actions) },
      { label: t('palette.groupPages'), items: filter(pages) },
      { label: t('palette.groupChats'), items: filter(chatItems).slice(0, MAX_CHAT_RESULTS) },
    ].filter((group) => group.items.length > 0);
  }, [chats.items, navigate, query, toggleTheme]);

  const options = groups.flatMap((group) => group.items);
  const active = options[Math.min(activeIndex, options.length - 1)];

  useEffect(() => setActiveIndex(0), [query]);

  // Keep the highlighted option in view
  useEffect(() => {
    if (active) listRef.current?.querySelector(`[data-id="${CSS.escape(active.id)}"]`)?.scrollIntoView({ block: 'nearest' });
  }, [active]);

  const run = (option) => {
    onClose();
    option.run();
  };

  const handleKeyDown = (event) => {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      const step = event.key === 'ArrowDown' ? 1 : -1;
      setActiveIndex((index) => (index + step + options.length) % Math.max(options.length, 1));
    } else if (event.key === 'Enter' && active) {
      event.preventDefault();
      run(active);
    }
  };

  return (
    <div className="palette__panel">
      <div className="palette__search">
        <Icon name="search" size={18} />
        <input
          className="palette__input"
          placeholder={t('palette.placeholder')}
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          onKeyDown={handleKeyDown}
          role="combobox"
          aria-expanded="true"
          aria-controls={listId}
          aria-activedescendant={active ? `${listId}-${active.id}` : undefined}
          aria-autocomplete="list"
          autoFocus
        />
        <Kbd>Esc</Kbd>
      </div>

      <div className="palette__results" id={listId} role="listbox" ref={listRef} aria-label={t('palette.label')}>
        {options.length === 0 && <p className="palette__empty">{t('palette.noResults')}</p>}
        {groups.map((group) => (
          <div key={group.label} role="group" aria-label={group.label}>
            <p className="palette__group" aria-hidden="true">
              {group.label}
            </p>
            {group.items.map((option) => (
              <div
                key={option.id}
                id={`${listId}-${option.id}`}
                data-id={option.id}
                role="option"
                aria-selected={option === active}
                className={`palette__option ${option === active ? 'palette__option--active' : ''}`}
                onMouseMove={() => setActiveIndex(options.indexOf(option))}
                onClick={() => run(option)}
              >
                <Icon name={option.icon} size={17} />
                <span className="palette__label">{option.label}</span>
                {option.shortcut && <Kbd>{shortcutLabel(option.shortcut)}</Kbd>}
              </div>
            ))}
          </div>
        ))}
      </div>
    </div>
  );
}
