import { useState } from 'react';
import Button from '../../components/Button';
import Modal from '../../components/Modal';
import { useToast } from '../../context/ToastContext';
import { t } from '../../i18n';
import { api } from '../../services';
import { errorMessage } from '../../utils/errors';

export default function DisconnectPlatformModal({ platform, onClose, onDisconnected }) {
  const toast = useToast();
  const [isWorking, setIsWorking] = useState(false);

  const confirm = async () => {
    if (!platform?.idUsable) return;
    setIsWorking(true);
    try {
      await api.armory.disconnect(platform.id);
      onDisconnected(platform.id);
      toast.show(t('armory.unlinked', { platform: platform.name }));
      onClose();
    } catch (error) {
      toast.error(errorMessage(error));
    } finally {
      setIsWorking(false);
    }
  };

  return (
    <Modal
      isOpen={Boolean(platform)}
      onClose={onClose}
      size="sm"
      title={platform ? t('armory.disconnectTitle', { platform: platform.name }) : ''}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            {t('common.cancel')}
          </Button>
          <Button variant="danger" onClick={confirm} isLoading={isWorking} disabled={!platform?.idUsable}>
            {t('armory.disconnect')}
          </Button>
        </>
      }
    >
      {platform && <p className="modal__text">{t('armory.disconnectBody', { platform: platform.name })}</p>}
    </Modal>
  );
}
