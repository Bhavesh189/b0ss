import { useMemo, useState } from 'react';
import Button from '../../components/Button';
import GuestNotice from '../../components/GuestNotice';
import Icon from '../../components/Icon';
import Skeleton from '../../components/Skeleton';
import { useToast } from '../../context/ToastContext';
import { useAsync } from '../../hooks/useAsync';
import { t } from '../../i18n';
import { api } from '../../services';
import { formatShortDate } from '../../utils/date';
import { errorMessage } from '../../utils/errors';
import { formatMoney, formatTokens } from '../../utils/tokens';
import { approxInCurrency, detectRegion, localCurrency } from '../../utils/region';
import { announceUsageChanged } from '../usage/useTokenUsage';
import { regionAllowed, transactionRows, walletView } from '../wallet/walletRows';
import { createTopupOnce } from '../wallet/topupOrder';
import { SettingsGroup, SettingsNote, SettingsSectionHeader } from './SettingsBlocks';
import UpiPayDialog from './UpiPayDialog';

/*
  Token wallet: "pay ₹X, get Y tokens". One-time payments, no subscription.
  No payment gateway: in India, Buy shows a UPI QR with the exact amount; the
  user pays from any UPI app, types the UPI transaction ID, and an admin
  approves it (tokens within 24 hours). Outside India the packs still show,
  converted into the user's currency (approximate), with "payments from your
  country are coming soon" instead of Buy. B0SS itself works everywhere.
*/
export default function WalletSection() {
  const wallet = useAsync(() => api.wallet.get().catch(() => null), []);
  const transactions = useAsync(() => api.wallet.listTransactions({ limit: 20 }), []);
  const usage = useAsync(() => api.auth.getUsage().catch(() => null), []);
  const data = wallet.data;
  const view = walletView(data);
  const region = useMemo(() => detectRegion(), []);
  const inIndia = regionAllowed(data?.paymentRegions, region);
  const currency = useMemo(() => localCurrency(region), [region]);
  // Test mode closes top-ups for normal users (server refuses them too).
  const testClosed = Boolean(view?.testClosed);
  const paymentsReady = Boolean(view?.paymentsAvailable) && !testClosed;
  const packs = view?.packs ?? [];
  const history = transactionRows(transactions.data?.items);
  const freeLeft = usage.data?.tokens?.free?.remaining;

  const refresh = () => {
    wallet.reload();
    transactions.reload();
    usage.reload();
    announceUsageChanged();
  };

  return (
    <>
      <SettingsSectionHeader title={t('settings.sections.wallet')} description={t('settings.descriptions.wallet')} />
      <GuestNotice />

      <div className="wallet-balance card">
        <div>
          <span className="wallet-balance__label">{t('wallet.balance')}</span>
          {wallet.isLoading ? (
            <Skeleton count={1} height={40} />
          ) : (
            <span className="wallet-balance__amount">{formatTokens(view?.tokens ?? 0)}</span>
          )}
          <span className="wallet-balance__unit">
            {t('wallet.tokens')}
            {typeof freeLeft === 'number' && freeLeft > 0 && ` · ${t('wallet.freeLeft', { free: formatTokens(freeLeft) })}`}
          </span>
        </div>
        <span className="wallet-balance__icon">
          <Icon name="wallet" size={22} />
        </span>
      </div>

      <SettingsGroup title={t('wallet.topUp')} description={t('wallet.topUpHint')}>
        {!wallet.isLoading && !paymentsReady && <SettingsNote icon={<Icon name="lock" size={15} />}>{t(testClosed ? 'wallet.testMode' : 'wallet.unavailable')}</SettingsNote>}
        {!wallet.isLoading && paymentsReady && !inIndia && (
          <SettingsNote icon={<Icon name="globe" size={15} />}>
            <strong>{t('wallet.abroad.title')}</strong> {t('wallet.abroad.body')}
          </SettingsNote>
        )}
        {packs.length > 0 && (
          <PackGrid packs={packs} disabled={!paymentsReady} abroad={!inIndia} region={region} currency={currency} fx={view?.fx} onPurchased={refresh} />
        )}
        {paymentsReady && inIndia && (
          <p className="wallet-secure-note">
            <Icon name="lock" size={13} />
            {t('wallet.upiNote')}
          </p>
        )}
        {!inIndia && view?.fx && <p className="wallet-secure-note">{t('wallet.approxNote', { currency })}</p>}
      </SettingsGroup>

      <SettingsGroup title={t('wallet.history')}>
        {transactions.isLoading ? (
          <Skeleton count={3} height={44} />
        ) : !history.length ? (
          <SettingsNote>{t('wallet.noTransactions')}</SettingsNote>
        ) : (
          <div className="data-table-wrap">
            <table className="data-table">
              <thead>
                <tr>
                  <th>{t('wallet.date')}</th>
                  <th>{t('wallet.description')}</th>
                  <th className="data-table__num">{t('wallet.tokens')}</th>
                  <th className="data-table__num">{t('wallet.amount')}</th>
                </tr>
              </thead>
              <tbody>
                {history.map((item) => (
                  <tr key={item.key}>
                    <td>{formatShortDate(item.createdAt)}</td>
                    <td>
                      {item.description}
                      {item.paymentId && <span className="wallet-tx__pid">{t('wallet.upi.ref', { ref: item.paymentId })}</span>}
                    </td>
                    <td className={`data-table__num ${item.credits > 0 ? 'is-positive' : ''}`}>
                      {item.credits > 0 ? '+' : ''}
                      {formatTokens(Math.abs(item.credits))}
                    </td>
                    <td className="data-table__num">{item.amount ? formatMoney(item.amount) : '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </SettingsGroup>
    </>
  );
}

function PackGrid({ packs, disabled, abroad, region, currency, fx, onPurchased }) {
  const toast = useToast();
  const [busyId, setBusyId] = useState(null);
  const [order, setOrder] = useState(null);

  const buy = async (pack) => {
    setBusyId(pack.id);
    try {
      // Shared flight: a concurrent buy elsewhere mints no duplicate order.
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
      <div className="topup__packs">
        {packs.map((pack) => {
          const approx = currency !== 'INR' ? approxInCurrency(pack.price.amount, currency, fx) : null;
          return (
            <div key={pack.id} className="topup__pack">
              {pack.badge && <span className="tag tag--accent">{pack.badge}</span>}
              <span className="topup__name">{pack.name}</span>
              <span className="topup__credits">{formatTokens(pack.tokens)}</span>
              <span className="topup__unit">{t('wallet.tokens')}</span>
              <span className="topup__price">{formatMoney(pack.price)}</span>
              {approx && <span className="topup__approx">≈ {approx}</span>}
              <span className="topup__rate">{t('wallet.perToken', { price: formatMoney({ amount: pack.perTokenAmount, currency: pack.price.currency }) })}</span>
              {abroad ? (
                <Button variant="secondary" disabled>
                  {t('wallet.abroad.button')}
                </Button>
              ) : (
                <Button variant={pack.badge ? 'primary' : 'secondary'} onClick={() => buy(pack)} isLoading={busyId === pack.id} disabled={disabled || (busyId && busyId !== pack.id)}>
                  {t('wallet.buy')}
                </Button>
              )}
            </div>
          );
        })}
      </div>
      {order && <UpiPayDialog order={order} onClose={() => setOrder(null)} onSubmitted={onPurchased} />}
    </>
  );
}
