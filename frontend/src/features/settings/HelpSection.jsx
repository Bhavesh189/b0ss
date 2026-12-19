import { useId, useState } from 'react';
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

import './HelpSection.css';

const FORMS = ['feedback', 'issue'];

export default function HelpSection() {
  const [params, setParams] = useSearchParams();
  const active = params.get('form') === 'issue' ? 'issue' : 'feedback';
  const prefix = useId();
  const select = (id) => {
    const next = new URLSearchParams(params);
    next.set('form', id);
    setParams(next, { replace: true });
  };

  return (
    <>
      <SettingsSectionHeader title={t('settings.sections.help')} description={t('settings.descriptions.help')} />
      <section className="support">
        <div className="support__tabs" role="tablist" aria-label={t('settings.sections.help')} onKeyDown={handleTabListKeyDown}>
          {FORMS.map((id) => (
            <button key={id} type="button" role="tab" id={prefix + id} aria-controls={prefix + id + '-panel'}
              aria-selected={active === id} tabIndex={active === id ? 0 : -1} onClick={() => select(id)}>
              <Icon name={id === 'feedback' ? 'chat' : 'issue'} size={17} />
              {t(`help.tabs.${id}`)}
            </button>
          ))}
        </div>
        {/* Keep drafts in memory only. Changing tabs must not clear either form. */}
        {FORMS.map((id) => (
          <div key={id} id={prefix + id + '-panel'} role="tabpanel" aria-labelledby={prefix + id} hidden={active !== id}>
            <SupportForm issue={id === 'issue'} />
          </div>
        ))}
      </section>

      {env.helpCenterUrl && (
        <a className="card help-center" href={env.helpCenterUrl} target="_blank" rel="noopener noreferrer">
          <Icon name="help" size={20} />
          <span className="help-center__text">
            <span className="help-center__title">{t('help.center')}</span>
            <span className="help-center__body">{t('help.centerBody')}</span>
          </span>
          <Icon name="external" size={16} />
        </a>
      )}
      <SettingsGroup>
        <details className="support-topic">
          <summary>{t('help.paymentsTitle')}</summary>
          <p className="settings-text">{t('help.paymentsBody')}</p>
        </details>
        <details className="support-topic">
          <summary>{t('help.contactTitle')}</summary>
          <p className="settings-text"><a href={`mailto:${CONTACT_EMAIL}`}>{CONTACT_EMAIL}</a></p>
          <p className="settings-text">{t('help.contactBody')}</p>
        </details>
      </SettingsGroup>
    </>
  );
}

function Rating({ rating, onChange, disabled }) {
  const name = useId();
  return (
    <fieldset className="support-rating" disabled={disabled}>
      <legend>{t('help.optionalRating')}</legend>
      <div className="rating">
        {[1, 2, 3, 4, 5].map((value) => (
          <label key={value} className={`rating__star ${value <= rating ? 'rating__star--on' : ''}`}>
            <input className="visually-hidden" type="radio" name={name} checked={rating === value}
              onChange={() => onChange(value)} aria-label={t('help.stars', { count: value })} />
            <Icon name="star" size={21} />
          </label>
        ))}
        {rating > 0 && <button type="button" onClick={() => onChange(0)}>{t('help.clearRating')}</button>}
      </div>
    </fieldset>
  );
}

function SupportForm({ issue }) {
  const toast = useToast();
  const [title, setTitle] = useState('');
  const [message, setMessage] = useState('');
  const [rating, setRating] = useState(0);
  const [share, setShare] = useState(false);
  const [sending, setSending] = useState(false);
  const [receipt, setReceipt] = useState(null);
  const limit = issue ? 8000 : 4000;
  const ready = message.trim() && (!issue || title.trim());
  const diagnostics = issue && share ? {
    userAgent: navigator.userAgent.slice(0, 500),
    url: window.location.pathname.slice(0, 2000),
    appVersion: APP.version.slice(0, 50),
  } : undefined;

  const send = async (event) => {
    event.preventDefault();
    if (sending || !ready) return;
    setSending(true);
    setReceipt(null);
    try {
      const result = issue
        ? await api.support.reportIssue({ title: title.trim(), description: message.trim(), includeDiagnostics: share, diagnostics })
        : await api.support.sendFeedback({ message: message.trim(), rating: rating || undefined });
      setReceipt(result?.id ?? '');
      setMessage('');
      setTitle('');
      setRating(0);
      setShare(false);
    } catch (error) {
      toast.error(errorMessage(error));
    } finally {
      setSending(false);
    }
  };

  return (
    <form className="support-form" onChange={() => setReceipt(null)} onSubmit={send} aria-busy={sending}>
      <p className="settings-text">{t(issue ? 'help.issueHint' : 'help.feedbackHint')}</p>
      {issue
        ? <TextField label={t('help.issueSummary')} value={title} onChange={setTitle} maxLength={140} disabled={sending} required />
        : <Rating rating={rating} onChange={setRating} disabled={sending} />}
      <TextField label={t(issue ? 'help.issueSteps' : 'help.message')} multiline rows={5} value={message}
        onChange={setMessage} maxLength={limit} disabled={sending} required
        hint={<span className="support-form__hint">
          {t('help.privacyTip')}
          <span>{t('help.characters', { count: message.length, limit })}</span>
        </span>} />
      {issue && (
        <SettingsRow label={t('help.diagnostics')} hint={t('help.diagnosticsHint')}>
          <Toggle checked={share} onChange={setShare} disabled={sending} label={t('help.diagnostics')} />
        </SettingsRow>
      )}
      {diagnostics && (
        <details className="support-topic support-topic--preview">
          <summary>{t('help.preview')}</summary>
          <dl>{Object.entries(diagnostics).map(([key, value]) => (
            <div key={key}><dt>{key}</dt><dd>{value}</dd></div>
          ))}</dl>
        </details>
      )}
      <div className="support-form__footer">
        <div role="status">
          {receipt !== null && (
            <div className="support-form__receipt">
              <Icon name="check" size={16} />
              <span>{t(issue ? 'help.issueSent' : 'help.thanks')}</span>
              {receipt && <small>{t('help.reference')} <code>{receipt}</code></small>}
            </div>
          )}
        </div>
        <Button type="submit" variant="primary" icon={<Icon name="sendPlane" size={15} />} isLoading={sending} disabled={!ready}>
          {t(issue ? 'help.submitIssue' : 'help.send')}
        </Button>
      </div>
    </form>
  );
}
