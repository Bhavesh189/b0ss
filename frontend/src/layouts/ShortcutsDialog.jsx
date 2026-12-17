import Kbd from '../components/Kbd';
import Modal from '../components/Modal';
import { SHORTCUTS } from '../config/app';
import { shortcutLabel } from '../hooks/useHotkeys';
import { t } from '../i18n';

const ROWS = [
  { labelKey: 'shortcuts.palette', keys: shortcutLabel(SHORTCUTS.commandPalette) },
  { labelKey: 'shortcuts.newHunt', keys: shortcutLabel(SHORTCUTS.newChat) },
  { labelKey: 'shortcuts.focusComposer', keys: shortcutLabel(SHORTCUTS.focusComposer) },
  { labelKey: 'shortcuts.toggleSidebar', keys: shortcutLabel(SHORTCUTS.toggleSidebar) },
  { labelKey: 'shortcuts.togglePanel', keys: shortcutLabel(SHORTCUTS.togglePanel) },
  { labelKey: 'shortcuts.showShortcuts', keys: '?' },
  { labelKey: 'shortcuts.send', keys: 'Enter' },
  { labelKey: 'shortcuts.newLine', keys: 'Shift + Enter' },
  { labelKey: 'shortcuts.close', keys: 'Esc' },
];

export default function ShortcutsDialog({ isOpen, onClose }) {
  return (
    <Modal isOpen={isOpen} onClose={onClose} title={t('account.shortcuts')} size="md">
      <dl className="shortcut-list">
        {ROWS.map((row) => (
          <div key={row.labelKey} className="shortcut-list__row">
            <dt>{t(row.labelKey)}</dt>
            <dd>
              <Kbd>{row.keys}</Kbd>
            </dd>
          </div>
        ))}
      </dl>
    </Modal>
  );
}
