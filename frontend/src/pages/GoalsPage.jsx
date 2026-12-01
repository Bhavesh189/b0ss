import { useState } from 'react';
import AsyncContent from '../components/AsyncContent';
import Button from '../components/Button';
import { TextField } from '../components/Field';
import Icon from '../components/Icon';
import Modal from '../components/Modal';
import PageHeader from '../components/PageHeader';
import { useToast } from '../context/ToastContext';
import { useAsync } from '../hooks/useAsync';
import { t } from '../i18n';
import { api } from '../services';
import { formatShortDate } from '../utils/date';
import { errorMessage } from '../utils/errors';
import ScheduledHunts from '../features/goals/ScheduledHunts';
import './GoalsPage.css';

export default function GoalsPage() {
  const goals = useAsync(() => api.goals.list(), []);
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

      <div className="segmented segmented--tabs page-tabs" role="tablist">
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
        isEmpty={goals.data?.length === 0}
        skeleton={{ count: 3, height: 168, layout: 'grid', minWidth: 300 }}
        empty={{ icon: 'goal', title: t('goals.emptyTitle'), description: t('goals.emptyBody'), action: newGoalButton }}
      >
        <div className="grid stagger" style={{ '--grid-min': '300px' }}>
          {goals.data?.map((goal) => (
            <GoalCard key={goal.id} goal={goal} />
          ))}
        </div>
      </AsyncContent>
      )}

      <NewGoalModal
        isOpen={isCreating}
        onClose={() => setIsCreating(false)}
        onCreated={(goal) => goals.setData((current) => [goal, ...(current ?? [])])}
      />
    </div>
  );
}

function GoalCard({ goal }) {
  const progressLabel = t('goals.complete', { percent: goal.progress });

  return (
    <article className="card card--interactive goal-card">
      <div className="goal-card__top">
        <span className={`goal-card__status goal-card__status--${goal.status}`}>{t(`goals.status.${goal.status}`)}</span>
        {goal.dueDate && <span className="goal-card__due">{t('goals.due', { date: formatShortDate(goal.dueDate) })}</span>}
      </div>

      <h2 className="goal-card__title">{goal.title}</h2>

      <div className="goal-card__progress">
        <div
          className="goal-card__bar"
          role="progressbar"
          aria-valuenow={goal.progress}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-label={progressLabel}
        >
          <span style={{ width: `${goal.progress}%` }} />
        </div>
        <span className="goal-card__percent">{goal.progress}%</span>
      </div>

      {goal.nextStep && (
        <p className="goal-card__next">
          <Icon name="arrowRight" size={15} />
          <span>
            <strong>{t('goals.next')}</strong> {goal.nextStep}
          </span>
        </p>
      )}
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
