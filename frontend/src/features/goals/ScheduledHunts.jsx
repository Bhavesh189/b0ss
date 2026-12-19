import { useState } from 'react';
import AsyncContent from '../../components/AsyncContent';
import Icon from '../../components/Icon';
import IconButton from '../../components/IconButton';
import { useToast } from '../../context/ToastContext';
import { useAsync } from '../../hooks/useAsync';
import { t } from '../../i18n';
import { api } from '../../services';
import { formatRelativeDate } from '../../utils/date';
import { errorMessage } from '../../utils/errors';
import { scheduleRows, replaceSchedule, removeSchedule } from './scheduleRows.js';

/*
  Hunts the agent runs on a schedule (GET /schedules). New schedules are
  created from a hunt by asking B0SS, so this list only pauses, resumes
  and deletes.
*/
export default function ScheduledHunts() {
  const schedules = useAsync(() => api.schedules.list(), []);
  const items = scheduleRows(schedules.data?.items);

  const replace = (updated) => schedules.setData((current) => ({ ...current, items: replaceSchedule(current?.items, updated) }));
  const drop = (id) => schedules.setData((current) => ({ ...current, items: removeSchedule(current?.items, id) }));

  return (
    <AsyncContent
      isLoading={schedules.isLoading}
      error={schedules.error}
      onRetry={schedules.reload}
      isEmpty={items.length === 0}
      skeleton={{ count: 3, height: 56 }}
      empty={{ icon: 'clock', title: t('schedules.emptyTitle'), description: t('schedules.emptyBody') }}
    >
      <ul className="list-card">
        {items.map((schedule) => (
          <ScheduleRow key={schedule.key} schedule={schedule} onChanged={replace} onRemoved={drop} />
        ))}
      </ul>
    </AsyncContent>
  );
}

function ScheduleRow({ schedule, onChanged, onRemoved }) {
  const toast = useToast();
  const [isBusy, setIsBusy] = useState(false);
  const isPaused = schedule.status === 'paused';

  const run = async (action) => {
    setIsBusy(true);
    try {
      await action();
    } catch (error) {
      toast.error(errorMessage(error));
    } finally {
      setIsBusy(false);
    }
  };

  return (
    <li className="list-row">
      <Icon name="clock" size={16} className="list-row__icon" />
      <div className="list-row__main">
        <p className="list-row__title">{schedule.title}</p>
        <p className="list-row__meta">
          <span className="mono">{schedule.cadence}</span>
          {schedule.nextRunAt && !isPaused && <span>{t('schedules.next', { when: formatRelativeDate(schedule.nextRunAt) })}</span>}
          {isPaused && <span>{t('schedules.paused')}</span>}
        </p>
      </div>
      <IconButton
        icon={isPaused ? 'play' : 'stop'}
        label={isPaused ? t('schedules.resume') : t('schedules.pause')}
        disabled={isBusy || !schedule.id}
        onClick={() => run(async () => onChanged(await api.schedules.update(schedule.id, { status: isPaused ? 'active' : 'paused' })))}
      />
      <IconButton
        icon="trash"
        label={t('common.delete')}
        disabled={isBusy || !schedule.id}
        onClick={() =>
          run(async () => {
            await api.schedules.remove(schedule.id);
            onRemoved(schedule.id);
          })
        }
      />
    </li>
  );
}
