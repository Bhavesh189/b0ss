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
import { AvatarDock } from '../avatar';
import { setAvatarSheetOpen } from '../avatarPanel/avatarPanelStore';

const openAvatarSheet = () => {
  // Desktop shows the avatar in the side panel; the dock only opens the sheet on smaller screens
  if (!window.matchMedia?.('(min-width: 1100px)').matches) setAvatarSheetOpen(true);
};
import './ChatHeader.css';

// Top of a hunt: the live avatar dock, the hunt title and its actions.
// On the home screen (no chatId) only the actions show; the hero carries the avatar.
export default function ChatHeader({ chatId, title, canManage = false }) {
  const { settings } = useSettings();
  const navigate = useNavigate();
  const chats = useChats();
  const toast = useToast();
  const [dialog, setDialog] = useState(null); // 'rename' | 'delete' | null
  const [draftTitle, setDraftTitle] = useState('');
  const [isSaving, setIsSaving] = useState(false);

  const openRename = () => {
    setDraftTitle(title);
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
      {chatId ? (
        <div className="chat-header__lead">
          <AvatarDock name={settings.assistantName} className="chat-header__dock" onClick={openAvatarSheet} />
          <h1 className="chat-header__title">{title}</h1>
        </div>
      ) : (
        <h1 className="visually-hidden">{title}</h1>
      )}

      <div className="chat-header__actions">
        {FEATURES.voiceCall && (
          <Link to={ROUTES.call} className="chat-header__call">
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
