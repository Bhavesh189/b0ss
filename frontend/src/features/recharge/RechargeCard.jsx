import { useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import Button from '../../components/Button';
import GoogleButton, { isGoogleSignInAvailable } from '../../components/auth/GoogleButton';
import { useAuth } from '../../context/AuthContext';
import { ROUTES } from '../../config/app';
import { t } from '../../i18n';
import { useToast } from '../../context/ToastContext';
import { errorMessage } from '../../utils/errors';
import { useAsync } from '../../hooks/useAsync';
import { api } from '../../services';
import { formatMoney, formatTokens } from '../../utils/tokens';
import { detectRegion } from '../../utils/region';
import UpiPayDialog from '../settings/UpiPayDialog';
import { announceUsageChanged } from '../usage/useTokenUsage';
import './RechargeCard.css';

/*
  Recharge card: shown when the message gate says no (HTTP 402 recharge_required).

  Every account gets one free message; after that a recharged wallet is needed.
  `notice` is the server's `error.details`: the predefined text in the user's
  own language (no AI tokens spent), its direction (RTL for Arabic, Urdu...),
  and which variant it is ("free" message used / "balance" finished).

  Guests have no wallet, so they sign in with Google first (same account and
  hunts), then the Recharge button appears.

  variant="inline"   inside a B0SS message bubble
  variant="composer" in place of the input box
*/
export default function RechargeCard({ notice = null, variant = 'composer', hideBody = false, className = '' }) {
  const { user, continueWithGoogle } = useAuth();
  const [isSaving, setIsSaving] = useState(false);
  const [error, setError] = useState('');

  // Test mode (Admin panel): one message per account, nothing to buy or link.
  const isTesting = notice?.variant === 'testing' || (!notice?.variant && user?.platformMode === 'test' && !user?.isAdmin);
  const isBalance = (notice?.variant ?? (user?.rechargedAt ? 'balance' : 'free')) === 'balance';
  const needsAccount = Boolean(user?.isGuest);
  const localized = notice?.text && notice?.language && notice.language !== 'en' ? notice : null;

  const onCredential = async (credential) => {
    setIsSaving(true);
    setError('');
    try {
      await continueWithGoogle(credential, { isGuest: true });
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setIsSaving(false);
    }
  };

  if (isTesting) {
    const text = notice?.text && notice?.language && notice.language !== 'en' ? notice : null;
    return (
      <section className={`recharge-card recharge-card--${variant} recharge-card--testing ${className}`.trim()} aria-labelledby={`recharge-title-${variant}`} data-testid="recharge-card">
        <div className="recharge-card__text">
          <h2 id={`recharge-title-${variant}`} className={hideBody ? 'visually-hidden' : 'recharge-card__title'}>{t('recharge.testingTitle')}</h2>
          {hideBody ? null : text ? (
            <p className="recharge-card__body" dir={text.dir} lang={text.language === 'hinglish' ? 'hi-Latn' : text.language}>{text.text}</p>
          ) : (
            <p className="recharge-card__body">{t('recharge.testingBody')}</p>
          )}
        </div>
      </section>
    );
  }

  // Guest token cap (Bhavesh, 2026-12-03): free tokens used up. Google only —
  // no packs, no email signup: signing in with Google is what unlocks more.
  if (notice?.variant === 'google_required') {
    return (
      <section className={`recharge-card recharge-card--${variant} recharge-card--google ${className}`.trim()} aria-labelledby={`recharge-title-${variant}`} data-testid="recharge-card">
        <div className="recharge-card__text">
          <h2 id={`recharge-title-${variant}`} className={hideBody ? 'visually-hidden' : 'recharge-card__title'}>{t('recharge.googleTitle')}</h2>
          {hideBody ? null : localized ? (
            <p className="recharge-card__body" dir={localized.dir} lang={localized.language === 'hinglish' ? 'hi-Latn' : localized.language}>
              {localized.text}
            </p>
          ) : (
            <p className="recharge-card__body">{t('recharge.googleBody')}</p>
          )}
        </div>
        <div className="recharge-card__action">
          {isGoogleSignInAvailable() ? (
            <GoogleButton onCredential={onCredential} text="continue_with" disabled={isSaving} fallback={<p className="recharge-card__note">{t('gate.loadFailed')}</p>} />
          ) : (
            <p className="recharge-card__note">{t('errors.googleNotConfigured')}</p>
          )}
          {error && (
            <p className="recharge-card__error" role="alert">
              {error}
            </p>
          )}
        </div>
      </section>
    );
  }

  return (
    <section className={`recharge-card recharge-card--${variant} ${className}`.trim()} aria-labelledby={`recharge-title-${variant}`} data-testid="recharge-card">
      <div className="recharge-card__text">
        {/* Inside a B0SS reply (hideBody) the bubble already says this in the
            user's language: no second English line, only a screen-reader label */}
        <h2 id={`recharge-title-${variant}`} className={hideBody ? 'visually-hidden' : 'recharge-card__title'}>
          {isBalance ? t('recharge.balanceTitle') : t('recharge.freeTitle')}
        </h2>
        {hideBody ? null : localized ? (
          <p className="recharge-card__body" dir={localized.dir} lang={localized.language === 'hinglish' ? 'hi-Latn' : localized.language}>
            {localized.text}
          </p>
        ) : (
          <p className="recharge-card__body">{needsAccount ? t('recharge.guestBody') : t('recharge.body')}</p>
        )}
      </div>
      <div className="recharge-card__action">
        {needsAccount ? (
          isGoogleSignInAvailable() ? (
            <GoogleButton onCredential={onCredential} text="continue_with" disabled={isSaving} fallback={<p className="recharge-card__note">{t('gate.loadFailed')}</p>} />
          ) : (
            <p className="recharge-card__note">{t('errors.googleNotConfigured')}</p>
          )
        ) : variant === 'inline' ? (
          <InlinePacks />
        ) : (
          <Link to={ROUTES.settingsSection('wallet')} className="recharge-card__link">
            <Button variant="primary" size="md">{t('recharge.cta')}</Button>
          </Link>
        )}
        {error && (
          <p className="recharge-card__error" role="alert">
            {error}
          </p>
        )}
      </div>
    </section>
  );
}

/*
  The token packs right inside B0SS's recharge reply: tap a pack and the UPI
  QR (exact amount) opens here, no trip to Settings. Outside India, or while
  payments are closed, the Wallet link stays the way in.
*/
function InlinePacks() {
  const wallet = useAsync(() => api.wallet.get().catch(() => null), []);
  const region = useMemo(() => detectRegion(), []);
  const toast = useToast();
  const [busyId, setBusyId] = useState(null);
  const [order, setOrder] = useState(null);
  const data = wallet.data;
  const inIndia = (data?.paymentRegions ?? ['IN']).includes(region);
  const ready = Boolean(data?.paymentsAvailable) && !(data?.platformMode === 'test' && data?.topupsOpen === false);
  const walletLink = (
    <Link to={ROUTES.settingsSection('wallet')} className="recharge-card__link">
      <Button variant="secondary" size="sm">{t('recharge.cta')}</Button>
    </Link>
  );
  if (wallet.isLoading) return null;
  if (!data?.packs?.length || !ready || !inIndia) return walletLink;

  const buy = async (pack) => {
    setBusyId(pack.id);
    try {
      setOrder(await api.wallet.createTopup({ packId: pack.id, region }));
    } catch (failure) {
      toast.error(errorMessage(failure));
    } finally {
      setBusyId(null);
    }
  };

  return (
    <>
      <div className="recharge-packs" role="list" aria-label={t('wallet.topUp')}>
        {data.packs.map((pack) => (
          <button
            key={pack.id}
            type="button"
            role="listitem"
            className={`recharge-pack ${pack.badge ? 'recharge-pack--featured' : ''}`}
            onClick={() => buy(pack)}
            disabled={Boolean(busyId)}
            aria-busy={busyId === pack.id || undefined}
          >
            <span className="recharge-pack__name">{pack.name}</span>
            <span className="recharge-pack__tokens">{formatTokens(pack.tokens)} {t('wallet.tokens')}</span>
            <span className="recharge-pack__price">{formatMoney(pack.price)}</span>
          </button>
        ))}
      </div>
      {order && (
        <UpiPayDialog
          order={order}
          onClose={() => setOrder(null)}
          onSubmitted={() => {
            wallet.reload();
            announceUsageChanged();
          }}
        />
      )}
    </>
  );
}
