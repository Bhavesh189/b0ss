import { useState } from 'react';
import Button from '../../components/Button';
import Icon from '../../components/Icon';
import ConnectPlatformModal from '../armory/ConnectPlatformModal';
import PlatformLogo from '../armory/PlatformLogo';
import GoogleGateCard from '../googleGate/GoogleGateCard';
import { useAuth } from '../../context/AuthContext';
import { useToast } from '../../context/ToastContext';
import { t } from '../../i18n';
import { api } from '../../services';
import { errorMessage } from '../../utils/errors';
import { findPlatformDef, secureCardView, vaultFieldLabel, vaultFieldType, vaultValues } from './secureCardState';
import './SecureCards.css';

/*
  The two cards B0SS puts on screen instead of ever asking for a secret in chat:

  - Connect card ("Connect Bugcrowd"): opens the Armory token dialog right here.
    The token goes straight to the server, which verifies it with the platform;
    the waiting hunt then resumes by itself. Guests see "Continue with Google" first.
  - Secure Vault card: the login/key fields for a target. Values are sent once to
    the server and cleared; the agent only ever gets a vault:<id> reference.

  Used inside the chat thread (as part of the conversation) and on the call
  screen. A card keeps its place in the history: once linked it reads
  "Connected", once ignored "Ignored" (it can still be connected later).
*/
export default function SecureCard({ card, onResolved, compact = false, docked = false }) {
  // Coerce once at the edge: junk payloads render nothing or an inert card,
  // never a crash in the thread / call screen (see secureCardState).
  const view = secureCardView(card);
  if (!view || view.status === 'superseded') return null;
  if (view.kind === 'connect') return <ConnectCard card={view} onResolved={onResolved} compact={compact} docked={docked} />;
  return <VaultCard card={view} onResolved={onResolved} compact={compact} />;
}

function ConnectCard({ card, onResolved, compact, docked }) {
  const { user } = useAuth();
  const toast = useToast();
  const [platform, setPlatform] = useState(null); // platform definition while the dialog is open
  const [isOpening, setIsOpening] = useState(false);
  const [isIgnoring, setIsIgnoring] = useState(false);
  const name = card.name;
  const status = card.status;

  if (status === 'approved') {
    return (
      <div className={`secure-card secure-card--done ${compact ? 'secure-card--compact' : ''}`} role="status" aria-label={t('secureCards.connectedTitle', { platform: name })}>
        <Icon name="check" size={16} className="secure-card__icon" />
        <div className="secure-card__body">
          <p className="secure-card__title">{t('secureCards.connectedTitle', { platform: name })}</p>
          <p className="secure-card__text">{t('secureCards.connectedBody', { platform: name })}</p>
        </div>
      </div>
    );
  }

  if (user?.isGuest && status === 'pending') {
    return <GoogleGateCard className="secure-card secure-card--google" body={t('secureCards.guestConnect', { platform: name })} />;
  }

  const open = async () => {
    if (!card.platform) return;
    setIsOpening(true);
    try {
      const def = findPlatformDef(await api.armory.listPlatforms(), card.platform);
      if (!def) throw new Error(t('secureCards.unknownPlatform', { platform: name }));
      setPlatform(def);
    } catch (error) {
      toast.error(errorMessage(error));
    } finally {
      setIsOpening(false);
    }
  };

  // Ignore = "not now": the hunt carries on without it (the card stays, muted).
  const ignore = async () => {
    if (!card.approvalId) return;
    setIsIgnoring(true);
    try {
      await api.approvals.deny(card.approvalId, { reason: 'ignored' });
      onResolved?.({ status: 'denied' });
    } catch (error) {
      toast.error(errorMessage(error));
    } finally {
      setIsIgnoring(false);
    }
  };

  const ignored = status === 'denied';

  // Docked above the input box: one slim row (logo, name + one-line reason,
  // Ignore / Connect). On a phone the buttons wrap under the text, full width.
  if (docked && status === 'pending') {
    const reason = card.description || t('secureCards.connectBody', { platform: name });
    return (
      <div className="secure-card secure-card--docked" role="group" aria-label={t('secureCards.connectTitle', { platform: name })}>
        <PlatformLogo platform={{ id: card.platform, name }} size={30} />
        <div className="secure-card__body">
          <p className="secure-card__title">{t('secureCards.connectTitle', { platform: name })}</p>
          <p className="secure-card__text" title={reason}>
            {reason}
          </p>
        </div>
        <div className="secure-card__actions">
          <Button size="sm" variant="ghost" onClick={ignore} isLoading={isIgnoring} disabled={isOpening || !card.approvalId}>
            {t('secureCards.ignore')}
          </Button>
          <Button size="sm" variant="primary" onClick={open} isLoading={isOpening} disabled={isIgnoring || !card.platform} aria-label={t('secureCards.connect', { platform: name })}>
            {t('secureCards.connectShort')}
          </Button>
        </div>
        <ConnectPlatformModal platform={platform} onClose={() => setPlatform(null)} onConnected={() => onResolved?.({ status: 'approved' })} />
      </div>
    );
  }

  return (
    <div className={`secure-card ${ignored ? 'secure-card--muted' : ''} ${compact ? 'secure-card--compact' : ''}`} role="group" aria-label={card.title || t('secureCards.connectTitle', { platform: name })}>
      <Icon name="link" size={16} className="secure-card__icon" />
      <div className="secure-card__body">
        <p className="secure-card__title">{t('secureCards.connectTitle', { platform: name })}</p>
        <p className="secure-card__text">{ignored ? t('secureCards.ignoredBody', { platform: name }) : card.description || t('secureCards.connectBody', { platform: name })}</p>
      </div>
      <div className="secure-card__actions">
        {status === 'pending' && (
          <Button size="sm" variant="ghost" onClick={ignore} isLoading={isIgnoring} disabled={isOpening || !card.approvalId}>
            {t('secureCards.ignore')}
          </Button>
        )}
        <Button size="sm" variant={ignored ? 'secondary' : 'primary'} onClick={open} isLoading={isOpening} disabled={isIgnoring || !card.platform}>
          {t('secureCards.connect', { platform: name })}
        </Button>
      </div>
      <ConnectPlatformModal platform={platform} onClose={() => setPlatform(null)} onConnected={() => onResolved?.({ status: 'approved' })} />
    </div>
  );
}

function VaultCard({ card, onResolved, compact }) {
  const toast = useToast();
  if (card.status !== 'pending') {
    return (
      <div className={`secure-card secure-card--done ${compact ? 'secure-card--compact' : ''}`} role="status">
        <Icon name="lock" size={16} className="secure-card__icon" />
        <div className="secure-card__body">
          <p className="secure-card__title">{t('secureCards.vaultTitle')}</p>
          <p className="secure-card__text">{card.status === 'approved' ? t('secureCards.vaultDone') : t('secureCards.vaultSkipped')}</p>
        </div>
      </div>
    );
  }
  return <VaultForm card={card} onResolved={onResolved} compact={compact} toast={toast} />;
}

function VaultForm({ card, onResolved, compact, toast }) {
  const fields = card.fields;
  const [values, setValues] = useState({});
  const [isSaving, setIsSaving] = useState(false);
  const [error, setError] = useState('');
  const complete = fields.every((field) => String(values[field] ?? '').trim());

  const save = async () => {
    if (!card.vaultId) return;
    setIsSaving(true);
    setError('');
    try {
      await api.vault.fulfil(card.vaultId, vaultValues(fields, values));
      setValues({});
      toast.success(t('secureCards.vaultSaved'));
      onResolved?.({ status: 'approved' });
    } catch (failure) {
      setError(errorMessage(failure));
    } finally {
      setIsSaving(false);
    }
  };

  return (
    <div className={`secure-card secure-card--vault ${compact ? 'secure-card--compact' : ''}`} role="group" aria-label={card.title || t('secureCards.vaultTitle')}>
      <Icon name="lock" size={16} className="secure-card__icon" />
      <div className="secure-card__body">
        <p className="secure-card__title">{t('secureCards.vaultTitle')}</p>
        <p className="secure-card__text">
          {card.label}
          {card.allowedHosts.length ? ` · ${t('secureCards.onlyFor', { hosts: card.allowedHosts.join(', ') })}` : ''}
        </p>
        <div className="secure-card__fields">
          {fields.map((field) => (
            <label key={field} className="secure-card__field">
              <span>{vaultFieldLabel(field)}</span>
              <input
                type={vaultFieldType(field)}
                autoComplete="off"
                spellCheck={false}
                value={values[field] ?? ''}
                onChange={(event) => setValues((current) => ({ ...current, [field]: event.target.value }))}
              />
            </label>
          ))}
        </div>
        {error && <p className="secure-card__error">{error}</p>}
        <p className="secure-card__hint">{t('secureCards.vaultHint')}</p>
      </div>
      <div className="secure-card__actions">
        <Button size="sm" variant="primary" onClick={save} isLoading={isSaving} disabled={!complete || !card.vaultId}>
          {t('secureCards.save')}
        </Button>
      </div>
    </div>
  );
}
