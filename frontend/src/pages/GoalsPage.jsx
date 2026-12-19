import { useState } from 'react';
import AsyncContent from '../components/AsyncContent';
import Button from '../components/Button';
import { TextField } from '../components/Field';
import Icon from '../components/Icon';
import IconButton from '../components/IconButton';
import { Link } from 'react-router-dom';
import { ROUTES } from '../config/app';
import Modal from '../components/Modal';
import PageHeader from '../components/PageHeader';
import { useToast } from '../context/ToastContext';
import { useAsync } from '../hooks/useAsync';
import { t } from '../i18n';
import { api } from '../services';
import { formatShortDate, formatTime } from '../utils/date';
import { errorMessage } from '../utils/errors';
import ScheduledHunts from '../features/goals/ScheduledHunts';
import { goalRows, replaceGoal, removeGoal, prependGoal } from '../features/goals/goalRows';
import './GoalsPage.css';
import { handleTabListKeyDown } from '../utils/tabKeys';

export default function GoalsPage() {
  const goals = useAsync(() => api.goals.list(), []);
  const rows = goalRows(goals.data);
  const [isCreating, setIsCreating] = useState(false);
  const [tab, setTab] = useState('goals'); // 'goals' | 'scheduled'

  const newGoalButton = (
    <Button variant="primary" icon={<Icon name="plus" size={18} />} onClick={() => setIsCreating(true)}>
      {t('goals.new')}
    </Button>
  );

  return (
    <div className="page">
      <PageHeader title={t('goals.title')} subtitle={t('goals.subtitle')} action={tab === 'goals' ? newGoalButton : null} />

      <div className="segmented segmented--tabs page-tabs" role="tablist" onKeyDown={handleTabListKeyDown}>
        {['goals', 'scheduled'].map((id) => (
          <button key={id} type="button" role="tab" aria-selected={tab === id} className="segmented__item" onClick={() => setTab(id)}>
            {t(`goals.tabs.${id}`)}
          </button>
        ))}
      </div>

      {tab === 'scheduled' ? (
        <ScheduledHunts />
      ) : (
      <AsyncContent
        isLoading={goals.isLoading}
        error={goals.error}
        onRetry={goals.reload}
        isEmpty={rows.length === 0}
        skeleton={{ count: 3, height: 120 }}
        empty={{ icon: 'goal', title: t('goals.emptyTitle'), description: t('goals.emptyBody'), action: newGoalButton }}
      >
        <div className="goal-list stagger">
          {rows.map((goal) => (
            <GoalCard
              key={goal.key}
              goal={goal}
              onChange={(next) => goals.setData((current) => replaceGoal(current, next))}
              onRemove={(goalId) => goals.setData((current) => removeGoal(current, goalId))}
            />
          ))}
        </div>
      </AsyncContent>
      )}

      <NewGoalModal
        isOpen={isCreating}
        onClose={() => setIsCreating(false)}
        onCreated={(goal) => goals.setData((current) => prependGoal(current, goal))}
      />
    </div>
  );
}

function GoalCard({ goal, onChange, onRemove }) {
  const toast = useToast();
  const [busy, setBusy] = useState(null);
  const progressLabel = t('goals.complete', { percent: goal.progress });
  const creatorText = goal.creatorKind === 'user' ? t('goals.byYou') : goal.creatorKind === 'subagent' ? t('goals.bySubagent', { name: goal.creatorLabel }) : t('goals.byAgent');

  const run = async (kind, action) => {
    // Single-flight: pause and delete must never race on one goal.
    if (busy || !goal.canAct) return;
    setBusy(kind);
    try {
      await action();
    } catch (error) {
      toast.error(errorMessage(error));
    } finally {
      setBusy(null);
    }
  };
  const togglePause = () =>
    run('pause', async () => onChange(goal.status === 'paused' ? await api.goals.resume(goal.id) : await api.goals.pause(goal.id)));
  const remove = () => run('remove', async () => {
    await api.goals.remove(goal.id);
    onRemove(goal.id);
    toast.success(t('goals.deleted'));
  });

  return (
    <article className={`goal-card goal-card--${goal.status}`}>
      <div className="goal-card__top">
        <span className={`goal-card__status goal-card__status--${goal.status}`}>{t(`goals.status.${goal.status}`)}</span>
        <span className="goal-card__by">{creatorText}</span>
      </div>

      <h2 className="goal-card__title">{goal.title}</h2>
      {(goal.target || goal.reason) && (
        <p className="goal-card__why">
          {goal.target && <span className="goal-card__target">{goal.target}</span>}
          {goal.reason && <span>{goal.reason}</span>}
        </p>
      )}

      <div className="goal-card__progress">
        <div className="goal-card__bar" role="progressbar" aria-valuenow={goal.progress} aria-valuemin={0} aria-valuemax={100} aria-label={progressLabel}>
          <span style={{ width: `${goal.progress}%` }} />
        </div>
        <span className="goal-card__percent">{goal.progress}%</span>
      </div>

      {goal.nextStep && (
        <p className="goal-card__next">
          <strong>{t('goals.next')}</strong> {goal.nextStep}
        </p>
      )}

      <div className="goal-card__footer">
        <span className="goal-card__when">
          {goal.status === 'done' && goal.outcome
            ? goal.outcome
            : goal.runAt
              ? t('goals.runsAt', { date: formatShortDate(goal.runAt), time: formatTime(goal.runAt) })
              : goal.dueDate
                ? t('goals.due', { date: formatShortDate(goal.dueDate) })
                : goal.lastRunAt
                  ? t('goals.lastRun', { date: formatShortDate(goal.lastRunAt) })
                  : ''}
        </span>
        <span className="goal-card__actions">
          {goal.chatId && (
            <Link className="goal-card__link" to={ROUTES.chat(goal.chatId)}>
              {t('goals.openHunt')}
            </Link>
          )}
          {goal.canAct && goal.status !== 'done' && (
            <Button size="sm" variant="ghost" onClick={togglePause} isLoading={busy === 'pause'} disabled={busy !== null}>
              {goal.status === 'paused' ? t('goals.resume') : t('goals.pause')}
            </Button>
          )}
          {goal.canAct && (
            <IconButton icon="trash" size={15} label={t('goals.delete', { title: goal.title })} onClick={remove} disabled={busy !== null} />
          )}
        </span>
      </div>
    </article>
  );
}

const EMPTY_FORM = { title: '', nextStep: '', dueDate: '' };

function NewGoalModal({ isOpen, onClose, onCreated }) {
  const toast = useToast();
  const [form, setForm] = useState(EMPTY_FORM);
  const [isSaving, setIsSaving] = useState(false);
  const setField = (key) => (value) => setForm((current) => ({ ...current, [key]: value }));

  const close = () => {
    setForm(EMPTY_FORM);
    onClose();
  };

  const save = async () => {
    if (isSaving) return;
    setIsSaving(true);
    try {
      const goal = await api.goals.create({
        title: form.title.trim(),
        nextStep: form.nextStep.trim(),
        dueDate: form.dueDate ? new Date(`${form.dueDate}T00:00:00`).toISOString() : null,
      });
      onCreated(goal);
      toast.success(t('goals.created'));
      close();
    } catch (error) {
      toast.error(errorMessage(error));
    } finally {
      setIsSaving(false);
    }
  };

  return (
    <Modal
      isOpen={isOpen}
      onClose={close}
      title={t('goals.new')}
      footer={
        <>
          <Button variant="ghost" onClick={close}>
            {t('common.cancel')}
          </Button>
          <Button variant="primary" onClick={save} isLoading={isSaving} disabled={!form.title.trim()}>
            {t('common.create')}
          </Button>
        </>
      }
    >
      <TextField label={t('goals.formTitle')} value={form.title} onChange={setField('title')} maxLength={120} autoFocus />
      <TextField label={t('goals.formNextStep')} hint={t('common.optional')} value={form.nextStep} onChange={setField('nextStep')} maxLength={200} />
      <TextField label={t('goals.formDue')} hint={t('common.optional')} type="date" value={form.dueDate} onChange={setField('dueDate')} />
    </Modal>
  );
}
