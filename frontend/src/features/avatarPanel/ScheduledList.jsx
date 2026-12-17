/*
  ScheduledList
  ---------------------------------------------------------------------------
  Desktop B0SS panel: the user's real scheduled messages, right under the
  avatar (text preview, when, Cancel). Quiet one-line empty state. Kept in
  sync with the "Schedule message" dialog through a small window event
  (SCHEDULED_CHANGED), and refreshed every minute so a message that has been
  sent drops off the list.
*/
import { useCallback, useEffect, useState } from 'react';
import { useToast } from '../../context/ToastContext';
import { t } from '../../i18n';
import { api } from '../../services';
import { errorMessage } from '../../utils/errors';
import { pollWhenVisible } from '../../utils/polling';

export const SCHEDULED_CHANGED = 'b0ss:scheduled-messages-changed';
const REFRESH_MS = 60_000;

/** Tell every list (panel + dialog) that scheduled messages changed. */
export const announceScheduledChanged = () => window.dispatchEvent(new Event(SCHEDULED_CHANGED));

export const formatWhen = (iso) =>
  new Date(iso).toLocaleString(undefined, { weekday: 'short', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' });

export default function ScheduledList() {
  const toast = useToast();
  const [state, setState] = useState({ items: [], loaded: false, failed: false });
  const [cancelling, setCancelling] = useState(null);

  const load = useCallback(async () => {
    try {
      const res = await api.scheduledMessages.list();
      setState({ items: res.items ?? [], loaded: true, failed: false });
    } catch (error) {
      // Guests / signed-out can't schedule: hide the section instead of an error
      const status = error?.status ?? error?.httpStatus;
      setState((prev) => ({ ...prev, loaded: true, failed: true, hidden: status === 401 || status === 403 }));
    }
  }, []);

  useEffect(() => {
    load();
    const stopPolling = pollWhenVisible(load, REFRESH_MS);
    window.addEventListener(SCHEDULED_CHANGED, load);
    return () => {
      stopPolling();
      window.removeEventListener(SCHEDULED_CHANGED, load);
    };
  }, [load]);

  const cancel = async (id) => {
    setCancelling(id);
    try {
      await api.scheduledMessages.cancel(id);
      setState((prev) => ({ ...prev, items: prev.items.filter((item) => item.id !== id) }));
      toast.success(t('scheduleMessage.cancelled'));
      announceScheduledChanged();
    } catch (error) {
      toast.error(errorMessage(error));
    } finally {
      setCancelling(null);
    }
  };

  const items = [...state.items].sort((a, b) => String(a.nextRunAt ?? '').localeCompare(String(b.nextRunAt ?? '')));

  if (state.hidden) return null;
  return (
    <section className="panel-scheduled" aria-label={t('scheduleMessage.upcoming')}>
      <h3 className="panel-scheduled__title">
        {t('avatarPanel.scheduledTitle')}
        {items.length > 0 && <span className="panel-scheduled__count">{items.length}</span>}
      </h3>
      {!state.loaded ? null : state.failed ? (
        <p className="panel-scheduled__empty">{t('scheduleMessage.loadFailed')}</p>
      ) : items.length === 0 ? (
        <p className="panel-scheduled__empty">{t('avatarPanel.scheduledNone')}</p>
      ) : (
        <ul className="panel-scheduled__list">
          {items.map((item) => (
            <li key={item.id} className="panel-scheduled__item">
              <div className="panel-scheduled__body">
                <span className="panel-scheduled__text" title={item.prompt || item.title}>
                  {item.prompt || item.title}
                </span>
                {item.nextRunAt && (
                  <time className="panel-scheduled__when" dateTime={item.nextRunAt}>
                    {formatWhen(item.nextRunAt)}
                  </time>
                )}
              </div>
              <button type="button" className="panel-scheduled__cancel" onClick={() => cancel(item.id)} disabled={cancelling === item.id} aria-label={`${t('scheduleMessage.cancel')}: ${item.prompt || item.title}`}>
                {t('scheduleMessage.cancel')}
              </button>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
