import { useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import Button from '../../components/Button';
import { TextField } from '../../components/Field';
import Icon from '../../components/Icon';
import Toggle from '../../components/Toggle';
import { APP } from '../../config/app';
import { env } from '../../config/env';
import { useToast } from '../../context/ToastContext';
import { t } from '../../i18n';
import { api } from '../../services';
import { CONTACT_EMAIL } from '../../content/legal';
import { errorMessage } from '../../utils/errors';
import { SettingsGroup, SettingsRow, SettingsSectionHeader } from './SettingsBlocks';
import { handleTabListKeyDown } from '../../utils/tabKeys';

const FORMS = ['feedback', 'issue'];

/*
  Help Center link plus the two support forms. ?form=issue opens straight on
  the issue form (used by "Report an issue" in the account menu).
*/
export default function HelpSection() {
  const [params, setParams] = useSearchParams();
  const form = FORMS.includes(params.get('form')) ? params.get('form') : 'feedback';
  const setForm = (next) => setParams({ form: next }, { replace: true });

  return (
    <>
      <SettingsSectionHeader title={t('settings.sections.help')} description={t('settings.descriptions.help')} />

      <HelpCenterCard url={env.helpCenterUrl} />

      <div className="segmented segmented--tabs" role="tablist" onKeyDown={handleTabListKeyDown}>
        {FORMS.map((id) => (
          <button key={id} type="button" role="tab" aria-selected={form === id} className="segmented__item" onClick={() => setForm(id)}>
            {t(`help.tabs.${id}`)}
          </button>
        ))}
      </div>
      {form === 'feedback' ? <FeedbackForm /> : <IssueForm />}

      <SettingsGroup title={t('help.paymentsTitle')}>
        <p className="settings-text">{t('help.paymentsBody')}</p>
      </SettingsGroup>
      <SettingsGroup title={t('help.contactTitle')}>
        <p className="settings-text">
          {t('help.contactEmail')} <a href={`mailto:${CONTACT_EMAIL}`}>{CONTACT_EMAIL}</a>
        </p>
        <p className="settings-text">{t('help.contactBody')}</p>
      </SettingsGroup>
    </>
  );
}

// Links out when VITE_HELP_CENTER_URL is set; until then it says so instead of a dead link
function HelpCenterCard({ url }) {
  const Tag = url ? 'a' : 'div';
  return (
    <Tag className="card help-center" {...(url && { href: url, target: '_blank', rel: 'noopener noreferrer' })}>
      <span className="help-center__icon">
        <Icon name="help" size={20} />
      </span>
      <span className="help-center__text">
        <span className="help-center__title">{t('help.center')}</span>
        <span className="help-center__body">{t('help.centerBody')}</span>
      </span>
      {url ? <Icon name="external" size={16} /> : <span className="tag">{t('armory.comingSoon')}</span>}
    </Tag>
  );
}

function FeedbackForm() {
  const toast = useToast();
  const [message, setMessage] = useState('');
  const [rating, setRating] = useState(0);
  const [isSending, setIsSending] = useState(false);

  const send = async () => {
    setIsSending(true);
    try {
      await api.support.sendFeedback({ message: message.trim(), ...(rating && { rating }) });
      toast.success(t('help.thanks'));
      setMessage('');
      setRating(0);
    } catch (error) {
      toast.error(errorMessage(error));
    } finally {
      setIsSending(false);
    }
  };

  return (
    <SettingsGroup title={t('help.feedbackTitle')} description={t('help.feedbackHint')}>
      <div className="rating" role="radiogroup" aria-label={t('help.rating')}>
        {[1, 2, 3, 4, 5].map((value) => (
          <button key={value} type="button" role="radio" aria-checked={rating === value} className={`rating__star ${value <= rating ? 'rating__star--on' : ''}`} onClick={() => setRating(value)} aria-label={t('help.stars', { count: value })}>
            <Icon name="star" size={18} />
          </button>
        ))}
      </div>
      <TextField label={t('help.message')} multiline rows={4} value={message} onChange={setMessage} maxLength={4000} />
      <div className="settings-actions">
        <Button variant="primary" onClick={send} isLoading={isSending} disabled={!message.trim()}>
          {t('help.send')}
        </Button>
      </div>
    </SettingsGroup>
  );
}

function IssueForm() {
  const toast = useToast();
  const [form, setForm] = useState({ title: '', description: '', includeDiagnostics: true });
  const [isSending, setIsSending] = useState(false);
  const set = (key) => (value) => setForm((current) => ({ ...current, [key]: value }));

  const send = async () => {
    setIsSending(true);
    try {
      // Diagnostics are only what helps reproduce a bug: browser, page and app version. No content.
      const diagnostics = form.includeDiagnostics ? { userAgent: navigator.userAgent, url: window.location.pathname, appVersion: APP.version } : undefined;
      await api.support.reportIssue({ title: form.title.trim(), description: form.description.trim(), includeDiagnostics: form.includeDiagnostics, diagnostics });
      toast.success(t('help.issueSent'));
      setForm({ title: '', description: '', includeDiagnostics: true });
    } catch (error) {
      toast.error(errorMessage(error));
    } finally {
      setIsSending(false);
    }
  };

  return (
    <SettingsGroup title={t('help.issueTitle')} description={t('help.issueHint')}>
      <TextField label={t('help.issueSummary')} value={form.title} onChange={set('title')} maxLength={140} />
      <TextField label={t('help.issueSteps')} multiline rows={5} value={form.description} onChange={set('description')} maxLength={8000} />
      <SettingsRow label={t('help.diagnostics')} hint={t('help.diagnosticsHint')}>
        <Toggle checked={form.includeDiagnostics} onChange={set('includeDiagnostics')} label={t('help.diagnostics')} />
      </SettingsRow>
      <div className="settings-actions">
        <Button variant="primary" onClick={send} isLoading={isSending} disabled={!form.title.trim() || !form.description.trim()}>
          {t('help.submitIssue')}
        </Button>
      </div>
    </SettingsGroup>
  );
}
