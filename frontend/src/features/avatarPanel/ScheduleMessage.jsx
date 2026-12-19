/*
  ScheduleMessage
  ---------------------------------------------------------------------------
  "Schedule message" from the B0SS panel (desktop) and the avatar sheet
  (phones). The user writes a message and picks a date and time in their own
  time zone. At that time the server posts it into the hunt as the user's own
  message, word for word, and B0SS replies (backend: POST /scheduled-messages,
  fired by the scheduler). Opened inside a hunt it can go to that hunt or to a
  new one; anywhere else it starts a new hunt.

  Below the form: what is already scheduled, each with Cancel.
*/
import { useCallback, useEffect, useRef, useState } from 'react';
import { useMatch } from 'react-router-dom';
import Button from '../../components/Button';
import Icon from '../../components/Icon';
import Modal from '../../components/Modal';
import { useToast } from '../../context/ToastContext';
import { t } from '../../i18n';
import { api } from '../../services';
import { errorMessage } from '../../utils/errors';
import { announceScheduledChanged, formatWhen, SCHEDULED_CHANGED } from './ScheduledList';
import { scheduledMessageRows } from './scheduledMessageRows';
import './ScheduleMessage.css';

const pad = (n) => String(n).padStart(2, '0');
/** A Date as the value a <input type="datetime-local"> wants (local time). */
const toLocalInput = (date) => `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;

/** Default: about an hour from now, on a 5-minute mark. */
function defaultTime() {
  const d = new Date(Date.now() + 60 * 60_000);
  d.setMinutes(Math.ceil(d.getMinutes() / 5) * 5, 0, 0);
  return toLocalInput(d);
}

const timeZone = () => {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Kolkata';
  } catch {
    return 'Asia/Kolkata';
  }
};


export default function ScheduleMessageDialog({ isOpen, onClose }) {
  const toast = useToast();
  const match = useMatch('/chat/:chatId');
  const currentChatId = match?.params.chatId ?? null;
  const [content, setContent] = useState('');
  const [when, setWhen] = useState(defaultTime);
  const [target, setTarget] = useState('this');
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const [list, setList] = useState({ items: [], loading: true, failed: false });
  const [cancelling, setCancelling] = useState(null);
  // Reopen + change-event loads overlap; only the newest may paint.
  const loadSeq = useRef(0);

  const load = useCallback(async () => {
    const seq = ++loadSeq.current;
    try {
      const res = await api.scheduledMessages.list();
      if (seq !== loadSeq.current) return;
      setList({ items: scheduledMessageRows(res), loading: false, failed: false });
    } catch {
      if (seq !== loadSeq.current) return;
      setList((prev) => ({ ...prev, loading: false, failed: true }));
    }
  }, []);

  // Fresh form and list each time it opens
  useEffect(() => {
    if (!isOpen) return;
    setError('');
    setWhen(defaultTime());
    setTarget(currentChatId ? 'this' : 'new');
    load();
  }, [isOpen, currentChatId, load]);

  // Changed elsewhere (scheduled here, cancelled in the panel): reload while open
  useEffect(() => {
    if (!isOpen) return undefined;
    window.addEventListener(SCHEDULED_CHANGED, load);
    return () => window.removeEventListener(SCHEDULED_CHANGED, load);
  }, [isOpen, load]);

  const submit = async () => {
    const text = content.trim();
    if (saving) return undefined;
    if (!text) return setError(t('scheduleMessage.empty'));
    const at = new Date(when);
    if (Number.isNaN(at.getTime()) || at.getTime() < Date.now() + 60_000) return setError(t('scheduleMessage.pastTime'));
    setError('');
    setSaving(true);
    try {
      const item = await api.scheduledMessages.create({
        content: text,
        at: at.toISOString(),
        chatId: target === 'this' ? currentChatId : null,
        timezone: timeZone(),
      });
      setContent('');
      toast.success(t('scheduleMessage.scheduled', { when: formatWhen(item?.nextRunAt) || formatWhen(at.toISOString()) }));
      announceScheduledChanged(); // the desktop panel's list updates too
    } catch (err) {
      setError(err?.code === 'recharge_required' ? t('scheduleMessage.rechargeNeeded') : errorMessage(err));
    } finally {
      setSaving(false);
    }
  };

  const cancel = async (id) => {
    if (cancelling) return; // one cancel at a time, no double-fire
    setCancelling(id);
    try {
      await api.scheduledMessages.cancel(id);
      loadSeq.current += 1; // invalidate any load started before the cancel
      setList((prev) => ({ ...prev, items: prev.items.filter((item) => item.id !== id) }));
      toast.success(t('scheduleMessage.cancelled'));
      announceScheduledChanged();
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      setCancelling(null);
    }
  };

  return (
    <Modal
      isOpen={isOpen}
      onClose={onClose}
      title={t('scheduleMessage.title')}
      description={t('scheduleMessage.intro')}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            {t('common.close')}
          </Button>
          <Button variant="primary" onClick={submit} isLoading={saving} icon={<Icon name="calendarClock" size={16} />}>
            {saving ? t('scheduleMessage.scheduling') : t('scheduleMessage.submit')}
          </Button>
        </>
      }
    >
      <div className="schedule-msg">
        <label className="schedule-msg__field">
          <span className="schedule-msg__label">{t('scheduleMessage.message')}</span>
          <textarea
            className="input input--multiline schedule-msg__text"
            value={content}
            onChange={(event) => setContent(event.target.value)}
            placeholder={t('scheduleMessage.placeholder')}
            maxLength={4000}
            rows={3}
          />
        </label>
        <div className="schedule-msg__row">
          <label className="schedule-msg__field">
            <span className="schedule-msg__label">{t('scheduleMessage.when')}</span>
            <input
              type="datetime-local"
              className="input schedule-msg__when"
              value={when}
              min={toLocalInput(new Date(Date.now() + 60_000))}
              onChange={(event) => setWhen(event.target.value)}
            />
          </label>
          {currentChatId && (
            <label className="schedule-msg__field">
              <span className="schedule-msg__label">{t('scheduleMessage.where')}</span>
              <select className="input input--select" value={target} onChange={(event) => setTarget(event.target.value)}>
                <option value="this">{t('scheduleMessage.thisHunt')}</option>
                <option value="new">{t('scheduleMessage.newHunt')}</option>
              </select>
            </label>
          )}
        </div>
        <p className="schedule-msg__tz">{t('scheduleMessage.timezone', { tz: timeZone() })}</p>
        {error && (
          <p className="schedule-msg__error" role="alert">
            {error}
          </p>
        )}

        <section className="schedule-msg__list" aria-label={t('scheduleMessage.upcoming')}>
          <h3>{t('scheduleMessage.upcoming')}</h3>
          {list.failed && list.items.length === 0 ? (
            <p className="schedule-msg__muted">{t('scheduleMessage.loadFailed')}</p>
          ) : !list.loading && list.items.length === 0 ? (
            <p className="schedule-msg__muted">{t('scheduleMessage.none')}</p>
          ) : (
            <ul>
              {list.items.map((item) => (
                <li key={item.key}>
                  <span className="schedule-msg__item-text">
                    <span className="schedule-msg__item-when">{item.nextRunAt ? formatWhen(item.nextRunAt) : ''}</span>
                    <span className="schedule-msg__item-body" title={item.text}>
                      {item.text}
                    </span>
                  </span>
                  {item.canCancel && (
                    <Button variant="ghost" size="sm" onClick={() => cancel(item.id)} disabled={cancelling === item.id}>
                      {t('scheduleMessage.cancel')}
                    </Button>
                  )}
                </li>
              ))}
            </ul>
          )}
        </section>
      </div>
    </Modal>
  );
}
