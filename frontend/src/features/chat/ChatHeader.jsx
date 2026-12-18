import { useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import Button from '../../components/Button';
import Icon from '../../components/Icon';
import Menu from '../../components/Menu';
import Modal from '../../components/Modal';
import { TextField } from '../../components/Field';
import { FEATURES, ROUTES } from '../../config/app';
import { useChats } from '../../context/ChatsContext';
import { useSettings } from '../../context/SettingsContext';
import { useToast } from '../../context/ToastContext';
import { t } from '../../i18n';
import { errorMessage } from '../../utils/errors';
import { useMediaQuery } from '../../hooks/useMediaQuery';
import { AvatarDock } from '../avatar';
import { setAvatarPanelOpen, setAvatarSheetOpen } from '../avatarPanel/avatarPanelStore';
import './ChatHeader.css';
import { callPath } from '../call/callLink';
import { displayChatTitle } from './chatTitle';

// Wide screens: the DP reopens the side panel; smaller screens: the bottom sheet.
const openAvatar = () => {
  if (window.matchMedia?.('(min-width: 1100px)').matches) setAvatarPanelOpen(true);
  else setAvatarSheetOpen(true);
};

// Top of a hunt: the hunt title on the left; on the right its actions and
// the avatar as a small DP (with the live step title), like an assistant's
// profile picture. On the home screen (no chatId) there is no title row.
// While the desktop side panel is open it shows the avatar, so the DP hides.
export default function ChatHeader({ chatId, title, canManage = false, spend = null }) {
  const { settings } = useSettings();
  const isPhone = useMediaQuery('(max-width: 760px)');
  const navigate = useNavigate();
  const chats = useChats();
  const toast = useToast();
  const [dialog, setDialog] = useState(null); // 'rename' | 'delete' | null
  const [draftTitle, setDraftTitle] = useState('');
  const [isSaving, setIsSaving] = useState(false);

  const openRename = () => {
    setDraftTitle(displayChatTitle(title) ?? '');
    setDialog('rename');
  };

  const run = async (action) => {
    setIsSaving(true);
    try {
      await action();
      setDialog(null);
    } catch (error) {
      toast.error(errorMessage(error));
    } finally {
      setIsSaving(false);
    }
  };

  const rename = () => run(() => chats.rename(chatId, draftTitle.trim()));

  const remove = () =>
    run(async () => {
      await chats.remove(chatId);
      toast.success(t('chat.deleted'));
      navigate(ROUTES.home, { replace: true });
    });

  return (
    <header className="chat-header">
      {/* Home already has its greeting <h1>; a second hidden one only confuses screen readers */}
      {chatId && <h1 className="chat-header__title">{displayChatTitle(title)}</h1>}

      <div className="chat-header__actions">
        {/* This hunt's spend so far (tokens + $), from the provider's usage events; only once a hunt has spent something */}
        {spend?.current?.tokens > 0 && (
          <span className="chat-header__spend" title={t('chat.huntSpend', { tokens: spend.current.tokens.toLocaleString('en-US'), cost: `$${spend.current.costUsd.toFixed(spend.current.costUsd < 0.01 ? 4 : 2)}` })}>
            {t('chat.huntSpend', { tokens: spend.current.tokens.toLocaleString('en-US'), cost: `$${spend.current.costUsd.toFixed(spend.current.costUsd < 0.01 ? 4 : 2)}` })}
          </span>
        )}
        {/* Phones: no header Call button (it sat hidden behind the DP); Call lives in the avatar sheet */}
        {FEATURES.voiceCall && !isPhone && (
          <Link to={callPath(chatId)} className="chat-header__call">
            <Icon name="phone" size={16} />
            <span>{t('chat.call')}</span>
          </Link>
        )}
        {chatId && canManage && (
          <Menu
            label={t('chat.menu')}
            items={[
              { label: t('common.rename'), icon: 'edit', onSelect: openRename },
              { label: t('common.delete'), icon: 'trash', tone: 'danger', onSelect: () => setDialog('delete') },
            ]}
          />
        )}
        <AvatarDock name={settings.assistantName} className="chat-header__dock" onClick={openAvatar} size={isPhone ? 54 : 40} />
      </div>

      <Modal
        isOpen={dialog === 'rename'}
        onClose={() => setDialog(null)}
        title={t('chat.renameTitle')}
        size="sm"
        footer={
          <>
            <Button variant="ghost" onClick={() => setDialog(null)}>
              {t('common.cancel')}
            </Button>
            <Button variant="primary" onClick={rename} isLoading={isSaving} disabled={!draftTitle.trim()}>
              {t('common.save')}
            </Button>
          </>
        }
      >
        <TextField
          label={t('chat.renameLabel')}
          value={draftTitle}
          onChange={setDraftTitle}
          onKeyDown={(event) => event.key === 'Enter' && draftTitle.trim() && rename()}
          autoFocus
        />
      </Modal>

      <Modal
        isOpen={dialog === 'delete'}
        onClose={() => setDialog(null)}
        title={t('chat.deleteTitle')}
        description={t('chat.deleteBody')}
        size="sm"
        footer={
          <>
            <Button variant="ghost" onClick={() => setDialog(null)}>
              {t('common.cancel')}
            </Button>
            <Button variant="danger" onClick={remove} isLoading={isSaving}>
              {t('common.delete')}
            </Button>
          </>
        }
      />
    </header>
  );
}
