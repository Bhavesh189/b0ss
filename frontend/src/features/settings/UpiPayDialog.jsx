import { useMemo, useState } from 'react';
import qrcode from 'qrcode-generator';
import Button from '../../components/Button';
import Modal from '../../components/Modal';
import { TextField } from '../../components/Field';
import { useToast } from '../../context/ToastContext';
import { t } from '../../i18n';
import { api } from '../../services';
import { errorMessage } from '../../utils/errors';
import { formatMoney, formatTokens } from '../../utils/tokens';
import { safeUpiUrl } from '../../utils/url';

/*
  Pay by UPI (India). No payment gateway:
    1. The QR / "Open UPI app" link carries B0SS's UPI ID and the exact amount.
    2. After paying, the user types the 12-digit UPI transaction ID (UTR).
    3. The order goes to Admin -> Payments; tokens arrive once it is approved
       (within 24 hours). Nothing here credits anything by itself.
  Only the UPI ID is shown, never bank details.
*/

/** QR as plain SVG squares (no innerHTML). Black on white so every UPI app can scan it. */
function UpiQr({ value }) {
  const { size, path } = useMemo(() => {
    const qr = qrcode(0, 'M');
    qr.addData(value);
    qr.make();
    const count = qr.getModuleCount();
    let d = '';
    for (let row = 0; row < count; row += 1) {
      for (let col = 0; col < count; col += 1) if (qr.isDark(row, col)) d += `M${col + 4} ${row + 4}h1v1h-1z`;
    }
    return { size: count + 8, path: d };
  }, [value]);
  return (
    <svg className="upi-pay__qr" viewBox={`0 0 ${size} ${size}`} role="img" aria-label={t('wallet.upi.qrLabel')} shapeRendering="crispEdges">
      <rect width={size} height={size} fill="#fff" />
      <path d={path} fill="#000" />
    </svg>
  );
}

const isPhone = () => typeof navigator !== 'undefined' && /Android|iPhone|iPad|iPod/i.test(navigator.userAgent || '');

export default function UpiPayDialog({ order, onClose, onSubmitted, defaultUtr = '' }) {
  const toast = useToast();
  const [utr, setUtr] = useState(defaultUtr);
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(order?.status === 'pending_review');
  const clean = utr.replace(/\s+/g, '');
  // Only a well-formed upi://pay intent reaches the QR / app link; a
  // tampered order falls back to the plain UPI ID shown below.
  const upiLink = safeUpiUrl(order?.upiLink);

  const submit = async () => {
    if (!/^\d{12}$/.test(clean)) {
      setError(t('wallet.upi.utrInvalid'));
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await api.wallet.submitPayment(order.topupId, { utr: clean });
      setDone(true);
      onSubmitted?.();
    } catch (failure) {
      setError(errorMessage(failure));
    } finally {
      setBusy(false);
    }
  };

  const copyId = async () => {
    try {
      await navigator.clipboard.writeText(order.upiId);
      toast.show(t('wallet.upi.copied'));
    } catch {
      /* clipboard blocked: the ID is visible anyway */
    }
  };

  // Enter in the UTR field submits, like the footer button: the field is
  // not inside a <form> (the button lives in the Modal footer slot), so the
  // browser has no implicit submission to trigger.
  const onUtrKeyDown = (event) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      submit();
    }
  };

  if (!order) return null;
  return (
    <Modal
      isOpen
      onClose={onClose}
      title={done ? t('wallet.upi.doneTitle') : t('wallet.upi.title')}
      footer={
        done ? (
          <Button variant="primary" onClick={onClose}>
            {t('wallet.upi.close')}
          </Button>
        ) : (
          <>
            <Button variant="secondary" onClick={onClose}>
              {t('wallet.upi.later')}
            </Button>
            <Button variant="primary" onClick={submit} isLoading={busy}>
              {t('wallet.upi.submit')}
            </Button>
          </>
        )
      }
    >
      {done ? (
        <div className="upi-pay upi-pay--done">
          <p className="upi-pay__thanks">{t('wallet.upi.thanks')}</p>
          <p className="upi-pay__muted">{t('wallet.upi.ref', { ref: order.paymentId || order.orderRef })}</p>
        </div>
      ) : (
        <div className="upi-pay">
          <div className="upi-pay__summary">
            <span className="upi-pay__amount">{formatMoney(order.amount)}</span>
            <span className="upi-pay__muted">{t('wallet.upi.forTokens', { tokens: formatTokens(order.tokens) })}</span>
          </div>
          <ol className="upi-pay__steps">
            <li>{t('wallet.upi.step1')}</li>
            <li>{t('wallet.upi.step2')}</li>
          </ol>
          {upiLink && (
            <div className="upi-pay__qr-wrap">
              <UpiQr value={upiLink} />
            </div>
          )}
          {isPhone() && upiLink && (
            <a className="button button--primary button--md upi-pay__app" href={upiLink}>
              {t('wallet.upi.openApp')}
            </a>
          )}
          <dl className="upi-pay__facts">
            <div>
              <dt>{t('wallet.upi.upiId')}</dt>
              <dd>
                <code>{order.upiId}</code>
                <button type="button" className="upi-pay__copy" onClick={copyId}>
                  {t('wallet.upi.copy')}
                </button>
              </dd>
            </div>
            <div>
              <dt>{t('wallet.upi.reference')}</dt>
              <dd>
                <code>{order.paymentId || order.orderRef}</code>
              </dd>
              <dd className="upi-pay__muted">{t('wallet.upi.referenceHint')}</dd>
            </div>
          </dl>
          <TextField
            label={t('wallet.upi.utrLabel')}
            hint={t('wallet.upi.utrHint')}
            error={error}
            value={utr}
            onChange={setUtr}
            onKeyDown={onUtrKeyDown}
            inputMode="numeric"
            autoComplete="off"
            maxLength={16}
            placeholder="123456789012"
          />
        </div>
      )}
    </Modal>
  );
}
