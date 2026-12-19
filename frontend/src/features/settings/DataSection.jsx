import { useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import Button from '../../components/Button';
import { TextField } from '../../components/Field';
import Icon from '../../components/Icon';
import Modal from '../../components/Modal';
import Toggle from '../../components/Toggle';
import { RESET_PHRASE, ROUTES } from '../../config/app';
import { env } from '../../config/env';
import { useSettings } from '../../context/SettingsContext';
import { t } from '../../i18n';
import { api } from '../../services';
import { errorMessage } from '../../utils/errors';
import { coerceExportJob, importFileProblem } from './exportJobState';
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

  const busy = useRef(false);

  // Exports can take a while on the server: poll until a download link is
  // ready. The job is coerced at the edge (exportJobState): only a
  // route-shaped id is polled, a failed/unknown job stops at once instead
  // of polling a minute and claiming "still preparing", and the
  // auto-clicked link must be our own signed export URL.
  const exportData = async () => {
    if (busy.current) return;
    busy.current = true;
    setIsExporting(true);
    const coerce = (raw) => coerceExportJob(raw, { apiBaseUrl: env.apiBaseUrl, pageUrl: window.location.href });
    await run(async () => {
      let job = coerce(await api.data.requestExport());
      for (let attempt = 0; job.canPoll && attempt < EXPORT_POLL_LIMIT; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, EXPORT_POLL_MS));
        const next = coerce(await api.data.getExport(job.exportId));
        // A poll answer for a different job is not this export.
        job = next.exportId === job.exportId ? next : { ...next, status: 'unknown', downloadUrl: null, canPoll: false };
      }
      if (job.status === 'failed') throw new Error(t('data.exportFailed'));
      if (job.status !== 'ready' || !job.downloadUrl) throw new Error(t('data.exportPending'));
      const link = Object.assign(document.createElement('a'), { href: job.downloadUrl, download: 'b0ss-export.json' });
      link.click();
    }, t('data.exportReady'));
    busy.current = false;
    setIsExporting(false);
  };

  const importMemory = async (file) => {
    if (!file || busy.current) return;
    busy.current = true;
    setIsImporting(true);
    await run(async () => {
      const problem = importFileProblem(file);
      if (problem) throw new Error(t(`data.import${problem[0].toUpperCase()}${problem.slice(1)}`));
      await api.data.importMemory(file);
    }, t('data.imported'));
    busy.current = false;
    setIsImporting(false);
    if (importInput.current) importInput.current.value = '';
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
    if (isResetting) return;
    setPhrase('');
    setError('');
    onClose();
  };

  const reset = async () => {
    if (isResetting || phrase !== RESET_PHRASE) return;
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
          <Button variant="ghost" onClick={close} disabled={isResetting}>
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
