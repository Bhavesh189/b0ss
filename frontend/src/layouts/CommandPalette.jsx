import * as Dialog from '@radix-ui/react-dialog';
import { Command } from 'cmdk';
import { useNavigate } from 'react-router-dom';
import Icon from '../components/Icon';
import Kbd from '../components/Kbd';
import { FEATURES, NAV_ITEMS, ROUTES, SHORTCUTS } from '../config/app';
import { useChats } from '../context/ChatsContext';
import { shortcutLabel } from '../hooks/useHotkeys';
import { t } from '../i18n';
import './CommandPalette.css';
import { useCallPath } from '../features/call/callLink';
import { displayChatTitle } from '../features/chat/chatTitle';

const MAX_HUNT_RESULTS = 8;

/*
  Ctrl/Cmd+K: quick actions, pages and recent hunts, filtered as you type.
  cmdk handles fuzzy filtering and keyboard navigation; Radix Dialog handles
  focus trapping, Escape and the overlay.
*/
export default function CommandPalette({ isOpen, onClose, onOpenShortcuts }) {
  const callTo = useCallPath(); // a call from a hunt continues that hunt
  const navigate = useNavigate();
  const chats = useChats();

  const run = (action) => () => {
    onClose();
    action();
  };
  const go = (to) => run(() => navigate(to));

  const pages = [...NAV_ITEMS.slice(1), { to: ROUTES.settings, labelKey: 'nav.settings', icon: 'settings' }];

  return (
    <Dialog.Root open={isOpen} onOpenChange={(open) => !open && onClose()}>
      <Dialog.Portal>
        <Dialog.Overlay className="palette__overlay" />
        <Dialog.Content className="palette" aria-describedby={undefined}>
          <Dialog.Title className="visually-hidden">{t('palette.label')}</Dialog.Title>
          <Command label={t('palette.label')} className="palette__panel" loop>
            <div className="palette__search">
              <Icon name="search" size={18} />
              <Command.Input className="palette__input" placeholder={t('palette.placeholder')} ref={(el) => { if (el && !el.dataset.autofocused) { el.dataset.autofocused = '1'; el.focus({ preventScroll: true }); } }} />
              <Kbd>Esc</Kbd>
            </div>

            <Command.List className="palette__list">
              <Command.Empty className="palette__empty">{t('palette.noResults')}</Command.Empty>

              <Command.Group heading={t('palette.groupActions')} className="palette__group">
                <PaletteItem icon="plus" label={t('nav.newChat')} shortcut={SHORTCUTS.newChat} onSelect={go(ROUTES.home)} />
                {FEATURES.voiceCall && <PaletteItem icon="phone" label={t('nav.startCall')} onSelect={go(callTo)} />}
                <PaletteItem icon="keyboard" label={t('account.shortcuts')} onSelect={run(onOpenShortcuts)} />
                <PaletteItem icon="palette" label={t('palette.appearance')} onSelect={go(ROUTES.settingsSection('general'))} />
              </Command.Group>

              <Command.Group heading={t('palette.groupPages')} className="palette__group">
                {pages.map((item) => (
                  <PaletteItem key={item.to} icon={item.icon} label={t(item.labelKey)} onSelect={go(item.to)} />
                ))}
              </Command.Group>

              {chats.items.length > 0 && (
                <Command.Group heading={t('palette.groupChats')} className="palette__group">
                  {chats.items.slice(0, MAX_HUNT_RESULTS).map((chat) => (
                    <PaletteItem
                      key={chat.id}
                      value={`${chat.title || t('chat.untitled')} ${chat.id}`}
                      icon="chat"
                      label={displayChatTitle(chat.title) || t('chat.untitled')}
                      onSelect={go(ROUTES.chat(chat.id))}
                    />
                  ))}
                </Command.Group>
              )}
            </Command.List>

            <footer className="palette__footer">
              <span>
                <Kbd>↑</Kbd>
                <Kbd>↓</Kbd> {t('palette.navigate')}
              </span>
              <span>
                <Kbd>↵</Kbd> {t('palette.open')}
              </span>
              <span className="palette__footer-hint">{t('palette.hint', { keys: shortcutLabel(SHORTCUTS.commandPalette) })}</span>
            </footer>
          </Command>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

function PaletteItem({ icon, label, shortcut, onSelect, value }) {
  return (
    <Command.Item className="palette__option" value={value ?? label} onSelect={onSelect}>
      <Icon name={icon} size={16} />
      <span className="palette__option-label">{label}</span>
      {shortcut && <Kbd>{shortcutLabel(shortcut)}</Kbd>}
    </Command.Item>
  );
}
