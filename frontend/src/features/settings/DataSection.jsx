import { useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import Button from '../../components/Button';
import { TextField } from '../../components/Field';
import Icon from '../../components/Icon';
import Modal from '../../components/Modal';
import Toggle from '../../components/Toggle';
import { RESET_PHRASE, ROUTES } from '../../config/app';
import { useSettings } from '../../context/SettingsContext';
import { t } from '../../i18n';
import { api } from '../../services';
import { errorMessage } from '../../utils/errors';
import { safeUrl } from '../../utils/url';
import MemoryPanel from './MemoryPanel';
import { SettingsGroup, SettingsRow, SettingsSectionHeader } from './SettingsBlocks';
import { useSettingsAction } from './useSettingsAction';

const EXPORT_POLL_MS = 3000;
const EXPORT_POLL_LIMIT = 20;

export default function DataSection() {
  const { settings, updateSetting } = useSettings();
  const run = useSettingsAction();
  const importInput = useRef(null);
  const [isExporting, setIsExporting] = useState(false);
  const [isImporting, setIsImporting] = useState(false);
  const [isResetOpen, setIsResetOpen] = useState(false);

  // Exports can take a while on the server: poll until a download link is ready
  const exportData = async () => {
    setIsExporting(true);
    await run(async () => {
      let job = await api.data.requestExport();
      for (let attempt = 0; job.status !== 'ready' && attempt < EXPORT_POLL_LIMIT; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, EXPORT_POLL_MS));
        job = await api.data.getExport(job.exportId);
      }
      // Same gate as every other API download: this link is auto-clicked,
      // so a tampered javascript:/data:/http value must never reach it.
      // The signed https URL (and the mock's same-origin blob:) pass.
      const downloadUrl = safeUrl(job.downloadUrl);
      if (!downloadUrl) throw new Error(t('data.exportPending'));
      const link = Object.assign(document.createElement('a'), { href: downloadUrl, download: 'b0ss-export.json' });
      link.click();
    }, t('data.exportReady'));
    setIsExporting(false);
  };

  const importMemory = async (file) => {
    if (!file) return;
    setIsImporting(true);
    await run(() => api.data.importMemory(file), t('data.imported'));
    setIsImporting(false);
    importInput.current.value = '';
  };

  return (
    <>
      <SettingsSectionHeader title={t('settings.sections.data')} description={t('settings.descriptions.data')} />

      <SettingsGroup title={t('data.yourData')}>
        <SettingsRow label={t('data.import')} hint={t('data.importHint')}>
          <Button size="sm" icon={<Icon name="upload" size={15} />} onClick={() => importInput.current?.click()} isLoading={isImporting}>
            {t('data.importButton')}
          </Button>
          <input ref={importInput} type="file" accept=".json,.md,.txt,application/json,text/plain" hidden onChange={(event) => importMemory(event.target.files?.[0])} />
        </SettingsRow>
        <SettingsRow label={t('data.export')} hint={t('data.exportHint')}>
          <Button size="sm" icon={<Icon name="download" size={15} />} onClick={exportData} isLoading={isExporting}>
            {t('data.exportButton')}
          </Button>
        </SettingsRow>
      </SettingsGroup>

      <MemoryPanel />

      <SettingsGroup title={t('data.privacy')}>
        <SettingsRow
          label={t('data.improveModels')}
          hint={
            <>
              {t('data.improveModelsHint')} <Link to={ROUTES.legal('privacy')}>{t('data.learnMore')}</Link>
            </>
          }
        >
          <Toggle checked={Boolean(settings.improveModels)} onChange={(value) => updateSetting('improveModels', value)} label={t('data.improveModels')} />
        </SettingsRow>
      </SettingsGroup>

      <SettingsGroup title={t('data.dangerZone')} tone="danger">
        <SettingsRow label={t('data.reset')} hint={t('data.resetHint')}>
          <Button size="sm" variant="danger" onClick={() => setIsResetOpen(true)}>
            {t('data.resetButton')}
          </Button>
        </SettingsRow>
      </SettingsGroup>

      <ResetDialog isOpen={isResetOpen} onClose={() => setIsResetOpen(false)} />
    </>
  );
}

// Destructive: the button only unlocks once the exact phrase is typed
function ResetDialog({ isOpen, onClose }) {
  const [phrase, setPhrase] = useState('');
  const [error, setError] = useState('');
  const [isResetting, setIsResetting] = useState(false);

  const close = () => {
    setPhrase('');
    setError('');
    onClose();
  };

  const reset = async () => {
    setIsResetting(true);
    try {
      await api.data.reset(phrase);
      // Everything is gone server-side; reload into a clean app
      window.location.assign(ROUTES.home);
    } catch (failure) {
      setError(errorMessage(failure));
      setIsResetting(false);
    }
  };

  return (
    <Modal
      isOpen={isOpen}
      onClose={close}
      title={t('data.resetTitle')}
      size="sm"
      footer={
        <>
          <Button variant="ghost" onClick={close}>
            {t('common.cancel')}
          </Button>
          <Button variant="danger" onClick={reset} isLoading={isResetting} disabled={phrase !== RESET_PHRASE}>
            {t('data.resetConfirm')}
          </Button>
        </>
      }
    >
      <p className="modal__text">{t('data.resetBody')}</p>
      <TextField
        label={t('data.resetType', { phrase: RESET_PHRASE })}
        value={phrase}
        onChange={setPhrase}
        autoComplete="off"
        spellCheck={false}
        error={error || undefined}
      />
    </Modal>
  );
}
