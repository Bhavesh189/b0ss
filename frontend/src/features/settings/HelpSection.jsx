import { useEffect, useId, useRef, useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import Button from '../../components/Button';
import { TextField } from '../../components/Field';
import Icon from '../../components/Icon';
import Toggle from '../../components/Toggle';
import SupportReference from '../../components/SupportReference';
import { useAuth } from '../../context/AuthContext';
import { APP, ROUTES } from '../../config/app';
import { env } from '../../config/env';
import { t } from '../../i18n';
import { api } from '../../services';
import { CONTACT_EMAIL } from '../../content/legal';
import { errorMessage } from '../../utils/errors';
import { SettingsRow } from './SettingsBlocks';
import { supportReceiptReference } from './supportReceipt';
import { handleTabListKeyDown } from '../../utils/tabKeys';
import SupportMark from './SupportMark';
import { filterArticles } from './supportSearch';
import './HelpSection.css';

const FORMS = ['feedback', 'issue'];
const TOPICS = ['picture', 'email', 'payment', 'report', 'privacy'];

function HelpHome({ select, hidden, returning }) {
  const search = useRef(null);
  const [query, setQuery] = useState('');
  const [open, setOpen] = useState('');
  const articles = TOPICS.map((topic) => ({
    topic,
    question: t(`help.${topic}Q`),
    answer: t(topic === 'privacy' ? 'help.contactBody' : topic === 'payment' ? 'help.paymentsBody' : `help.${topic}A`),
  }));
  const results = filterArticles(articles, query);
  const searching = Boolean(query.trim());

  useEffect(() => {
    if (hidden) return;
    const focusSearch = (event) => {
      if (event.defaultPrevented || event.key !== '/' || event.altKey || event.metaKey || event.ctrlKey ||
        event.target.isContentEditable || event.target.closest?.('input, select, textarea, [role="dialog"]') || document.querySelector('[role="dialog"][aria-modal="true"]')) return;
      event.preventDefault();
      search.current?.focus({ preventScroll: true });
    };
    document.addEventListener('keydown', focusSearch);
    return () => document.removeEventListener('keydown', focusSearch);
  }, [hidden]);

  const openForm = (id) => (event) => {
    returning.current = event.currentTarget;
    select(id);
  };

  const clear = () => {
    setQuery('');
    setOpen('');
    search.current.focus({ preventScroll: true });
  };

  return (
    <div hidden={hidden}>
      <header className="care-hero">
        <div className="care-hero__text">
          <h2>{t('help.welcome')}</h2>
          <div role="search" className="care-search">
            <Icon name="search" size={20} />
            <input ref={search} type="search" value={query} aria-label={t('help.search')}
              placeholder={t('help.searchPlaceholder')} maxLength={120} autoComplete="off"
              onChange={(event) => { setQuery(event.target.value); setOpen(''); }}
              onKeyDown={(event) => {
                if (event.key === 'Escape' && !event.nativeEvent.isComposing) { event.preventDefault(); clear(); }
                if (event.key === 'Enter' && results.length && !event.nativeEvent.isComposing) {
                  event.preventDefault();
                  setOpen(results[0].topic);
                  document.getElementById('help-topic-' + results[0].topic)?.focus({ preventScroll: true });
                }
              }} />
            {query ? <button type="button" onClick={clear} aria-label={t('help.clear')}><Icon name="close" size={18} /></button> : <kbd aria-hidden="true">/</kbd>}
          </div>
        </div>
        <SupportMark />
      </header>

      <div className="care-options" hidden={searching}>
        {[
          ['feedback', 'chat', 'feedbackCard', 'feedbackDetail'],
          ['issue', 'issue', 'issueTitle', 'issueDetail'],
          ['privacy', 'lock', 'privacyCard', 'privacyDetail'],
        ].map(([id, icon, title, detail]) => {
          const content = (
            <>
              <span className="care-option__icon"><Icon name={icon} size={22} /></span>
              <span className="care-option__text">
                <strong>{t('help.' + title)}</strong>
                <span>{t('help.' + detail)}</span>
              </span>
              <Icon name="arrowRight" className="care-option__arrow" size={18} />
            </>
          );
          if (id === 'privacy') return <Link className="care-option" key={id} to={ROUTES.legal('privacy')}>{content}</Link>;
          return (
            <button className="care-option" type="button" key={id} onClick={openForm(id)}>{content}</button>
          );
        })}
      </div>

      <section className="care-faq">
        <header>
          <h3 aria-live="polite">{searching ? t('help.matches', { count: results.length }) : t('help.popular')}</h3>
          {env.helpCenterUrl && <a href={env.helpCenterUrl} target="_blank" rel="noopener noreferrer">{t('help.center')} <Icon name="external" size={14}/></a>}
        </header>
        {!results.length && <div className="care-empty">
          <strong>{t('help.noMatch')}</strong>
          <p>{t('help.tryAnother')}</p>
          <button type="button" onClick={clear}>{t('help.clear')}</button>
          <button type="button" onClick={openForm('issue')}>{t('help.issueTitle')}</button>
        </div>}
        {results.map(({ topic, question, answer }) => (
          <div className="care-question" key={topic}>
            <h4>
              <button type="button" id={'help-topic-' + topic}
                aria-expanded={open === topic} aria-controls={'help-answer-' + topic}
                onClick={() => setOpen(open === topic ? '' : topic)}>
                {question}<Icon name="plus" size={19}/>
              </button>
            </h4>
            <div className="care-answer" id={'help-answer-' + topic} hidden={open !== topic}>
              <p>{answer}</p>
              {(topic === 'picture' || topic === 'email') && (
                <Link to={ROUTES.settingsSection('general')}>
                  {t('help.openAccount')} <Icon name="arrowRight" size={16} />
                </Link>
              )}
              {topic === 'report' && (
                <button type="button" onClick={openForm('issue')}>
                  {t('help.issueTitle')} <Icon name="arrowRight" size={16} />
                </button>
              )}
              {(topic === 'privacy' || topic === 'payment') && <a href={`mailto:${CONTACT_EMAIL}`}>{CONTACT_EMAIL}</a>}
            </div>
          </div>
        ))}
      </section>
      <div className="care-contact">
        {t('help.contactPrompt')}
        <a href={`mailto:${CONTACT_EMAIL}`}>{t('help.emailSupport')} <Icon name="arrowRight" size={16} /></a>
      </div>
    </div>
  );
}

export default function HelpSection() {
  const { user } = useAuth();
  // Keep drafts across form tabs, but never across account changes.
  return <HelpContent key={user?.id} />;
}

function HelpContent() {
  const [params, setParams] = useSearchParams();
  const navigate = useNavigate();
  const active = FORMS.includes(params.get('form')) ? params.get('form') : null;
  const prefix = useId();
  const returning = useRef(null);
  const back = useRef(null);
  const previous = useRef(active);
  const select = (id) => {
    // A form opened here has a Help entry behind it. A direct link might not.
    if (!id && returning.current) {
      navigate(-1);
      return;
    }
    const next = new URLSearchParams(params);
    if (id) next.set('form', id);
    else next.delete('form');
    // Back should exit the form, even after switching between its tabs.
    setParams(next, { replace: Boolean(active) });
  };

  useEffect(() => {
    if (active && !previous.current) back.current?.focus({ preventScroll: true });
    if (!active && previous.current) (returning.current ?? document.querySelector('.care-search input'))?.focus({ preventScroll: true });
    previous.current = active;
  }, [active]);

  return (
    <div className="care">
      <HelpHome hidden={Boolean(active)} returning={returning} select={select} />
      <div hidden={!active}>
        <button ref={back} type="button" className="care-back" onClick={() => select(null)}>
          <Icon name="chevronLeft" size={17} />{t('help.back')}
        </button>
        <h2 className="care-heading">{t('settings.sections.help')}</h2>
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
          {FORMS.map((id) => (
            <div key={id} id={prefix + id + '-panel'} role="tabpanel" aria-labelledby={prefix + id} hidden={active !== id}>
              <SupportForm issue={id === 'issue'} active={active === id} />
            </div>
          ))}
        </section>
      </div>
    </div>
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

function SupportForm({ issue, active }) {
  const [title, setTitle] = useState('');
  const [message, setMessage] = useState('');
  const [rating, setRating] = useState(0);
  const [share, setShare] = useState(false);
  const [sending, setSending] = useState(false);
  const [receipt, setReceipt] = useState(null);
  const [failure, setFailure] = useState('');
  const [offline, setOffline] = useState(false);
  const response = useRef(null);
  const form = useRef(null);
  const restart = useRef(false);
  const limit = issue ? 8000 : 4000;
  const ready = message.trim() && (!issue || title.trim());
  const diagnostics = issue && share ? {
    userAgent: navigator.userAgent.slice(0, 500),
    url: window.location.pathname.slice(0, 2000),
    appVersion: APP.version.slice(0, 50),
  } : undefined;

  useEffect(() => {
    if (!active || receipt !== null) return;
    const refresh = () => setOffline(navigator.onLine === false);
    refresh();
    window.addEventListener('online', refresh);
    window.addEventListener('offline', refresh);
    return () => {
      window.removeEventListener('online', refresh);
      window.removeEventListener('offline', refresh);
    };
  }, [active, receipt]);

  const send = async (event) => {
    event.preventDefault();
    if (sending || !ready) return;
    setFailure('');
    setSending(true);
    setReceipt(null);
    try {
      const result = issue
        ? await api.support.reportIssue({ title: title.trim(), description: message.trim(), includeDiagnostics: share, diagnostics })
        : await api.support.sendFeedback({ message: message.trim(), rating: rating || undefined });
      setReceipt(supportReceiptReference(result));
      setMessage('');
      setTitle('');
      setRating(0);
      setShare(false);
    } catch (error) {
      setFailure(errorMessage(error));
    } finally {
      setSending(false);
    }
  };

  useEffect(() => {
    if (receipt !== null && response.current?.getClientRects().length) response.current.focus({ preventScroll: true });
    if (receipt === null && restart.current) {
      restart.current = false;
      form.current?.querySelector('.input')?.focus({ preventScroll: true });
    }
  }, [receipt]);

  if (receipt !== null) {
    return (
      <div className="support-receipt">
        <span className="support-receipt__seal"><Icon name="check" size={28} strokeWidth={2.2}/></span>
        <h3 tabIndex={-1} ref={response}>{t('help.received')}</h3>
        {receipt && <><p>{t('help.captured')}</p><SupportReference id={receipt} /></>}
        <Button onClick={() => { restart.current = true; setReceipt(null); }}>{t('help.another')}</Button>
      </div>
    );
  }

  return (
    <form ref={form} className="support-form" onSubmit={send} aria-busy={sending}>
      <p className="settings-text">{t(issue ? 'help.issueHint' : 'help.feedbackHint')}</p>
      {issue
        ? <TextField label={t('help.issueSummary')} placeholder={t('help.titlePlaceholder')} value={title} onChange={setTitle} maxLength={140} disabled={sending} required />
        : <Rating rating={rating} onChange={setRating} disabled={sending} />}
      <TextField label={t(issue ? 'help.issueSteps' : 'help.message')} multiline rows={5} placeholder={t(issue ? 'help.stepsPlaceholder' : 'help.feedbackPlaceholder')} value={message}
        onChange={setMessage} maxLength={limit} disabled={sending} required
        hint={<span className="support-form__hint">
          <span><Icon name="lock" size={13} /> {t('help.privacyTip')}</span>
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
      {offline && <p className="support-form__offline" role="status"><Icon name="wifiOff" size={18} />{t('help.offline')}</p>}
      {failure && <p className="support-form__failure" role="alert">{failure} {t('help.failed')}</p>}
      <div className="support-form__footer">
        <Button type="submit" variant="primary" icon={<Icon name="sendPlane" size={15} />} isLoading={sending} disabled={!ready}>
          {t(sending ? 'help.sending' : issue ? 'help.submitIssue' : 'help.send')}
        </Button>
      </div>
    </form>
  );
}
