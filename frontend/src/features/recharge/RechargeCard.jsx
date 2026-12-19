import { useId, useMemo, useState } from 'react';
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
import { regionAllowed, walletView } from '../wallet/walletRows';
import { createTopupOnce } from '../wallet/topupOrder';
import { noticeView } from './rechargeNotice';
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
export default function RechargeCard({ notice = null, variant: variantProp = 'composer', hideBody: hideBodyProp = false, className: classNameProp = '' }) {
  const { user, continueWithGoogle } = useAuth();
  const [isSaving, setIsSaving] = useState(false);
  const [error, setError] = useState('');
  // Several inline cards can sit in one chat history: ids must not repeat.
  const titleId = `recharge-title-${useId().replace(/:/g, '')}`;
  const variant = variantProp === 'inline' ? 'inline' : 'composer';
  const hideBody = hideBodyProp === true;
  const className = typeof classNameProp === 'string' ? classNameProp : '';
  // The notice is server/persisted data: only render-safe fields reach React.
  const view = noticeView(notice);
  const localized = view.localized;

  // Test mode (Admin panel): one message per account, nothing to buy or link.
  const isTesting = view.variant === 'testing' || (!view.variant && user?.platformMode === 'test' && !user?.isAdmin);
  const isBalance = (view.variant || (user?.rechargedAt ? 'balance' : 'free')) === 'balance';
  const needsAccount = Boolean(user?.isGuest);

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
    const text = localized;
    return (
      <section className={`recharge-card recharge-card--${variant} recharge-card--testing ${className}`.trim()} aria-labelledby={titleId} data-testid="recharge-card">
        <div className="recharge-card__text">
          <h2 id={titleId} className={hideBody ? 'visually-hidden' : 'recharge-card__title'}>{t('recharge.testingTitle')}</h2>
          {hideBody ? null : text ? (
            <p className="recharge-card__body" dir={text.dir} lang={text.lang}>{text.text}</p>
          ) : (
            <p className="recharge-card__body">{t('recharge.testingBody')}</p>
          )}
        </div>
      </section>
    );
  }

  // Guest token cap (Bhavesh, 2026-12-03): free tokens used up. Google only —
  // no packs, no email signup: signing in with Google is what unlocks more.
  if (view.variant === 'google_required') {
    return (
      <section className={`recharge-card recharge-card--${variant} recharge-card--google ${className}`.trim()} aria-labelledby={titleId} data-testid="recharge-card">
        <div className="recharge-card__text">
          <h2 id={titleId} className={hideBody ? 'visually-hidden' : 'recharge-card__title'}>{t('recharge.googleTitle')}</h2>
          {hideBody ? null : localized ? (
            <p className="recharge-card__body" dir={localized.dir} lang={localized.lang}>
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
    <section className={`recharge-card recharge-card--${variant} ${className}`.trim()} aria-labelledby={titleId} data-testid="recharge-card">
      <div className="recharge-card__text">
        {/* Inside a B0SS reply (hideBody) the bubble already says this in the
            user's language: no second English line, only a screen-reader label */}
        <h2 id={titleId} className={hideBody ? 'visually-hidden' : 'recharge-card__title'}>
          {isBalance ? t('recharge.balanceTitle') : t('recharge.freeTitle')}
        </h2>
        {hideBody ? null : localized ? (
          <p className="recharge-card__body" dir={localized.dir} lang={localized.lang}>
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
  const view = walletView(data);
  const packs = view?.packs ?? [];
  const inIndia = regionAllowed(data?.paymentRegions, region);
  const ready = Boolean(view?.paymentsAvailable) && !view?.testClosed;
  const walletLink = (
    <Link to={ROUTES.settingsSection('wallet')} className="recharge-card__link">
      <Button variant="secondary" size="sm">{t('recharge.cta')}</Button>
    </Link>
  );
  if (wallet.isLoading) return null;
  if (!packs.length || !ready || !inIndia) return walletLink;

  const buy = async (pack) => {
    setBusyId(pack.id);
    try {
      // Shared flight: a second card's tap mints no duplicate order.
      const created = await createTopupOnce((args) => api.wallet.createTopup(args), { packId: pack.id, region });
      if (created) setOrder(created);
    } catch (failure) {
      toast.error(errorMessage(failure));
    } finally {
      setBusyId(null);
    }
  };

  return (
    <>
      <div className="recharge-packs" role="list" aria-label={t('wallet.topUp')}>
        {packs.map((pack) => (
          <button
            key={pack.key}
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
