import PageHeader from '../components/PageHeader';
import Button from '../components/Button';
import Icon from '../components/Icon';
import Skeleton from '../components/Skeleton';
import { useAsync } from '../hooks/useAsync';
import { getGoals } from '../services/api';
import './GoalsPage.css';

const statusText = {
  'on-track': 'On track',
  'needs-attention': 'Needs attention',
};

export default function GoalsPage() {
  const { data: goals, isLoading } = useAsync(getGoals);

  return (
    <div className="page">
      <PageHeader
        title="Goals"
        subtitle="The things you're working towards. I'll keep nudging them forward."
        action={<Button variant="primary" icon={<Icon name="plus" size={18} />}>New goal</Button>}
      />

      {isLoading ? (
        <Skeleton count={3} height={150} />
      ) : (
        <div className="goals-grid">
          {goals.map((goal) => (
            <GoalCard key={goal.id} goal={goal} />
          ))}
        </div>
      )}
    </div>
  );
}

function GoalCard({ goal }) {
  return (
    <article className="card goal-card">
      <div className="goal-card__top">
        <span className={`goal-card__status goal-card__status--${goal.status}`}>
          {statusText[goal.status]}
        </span>
        <span className="goal-card__due">Due {goal.dueLabel}</span>
      </div>

      <h2 className="goal-card__title">{goal.title}</h2>

      <div className="goal-card__progress" aria-label={`${goal.progress}% complete`}>
        <div className="goal-card__progress-bar" style={{ width: `${goal.progress}%` }} />
      </div>

      <div className="goal-card__bottom">
        <p className="goal-card__next">
          <span className="muted">Next: </span>
          {goal.nextStep}
        </p>
        <span className="goal-card__percent">{goal.progress}%</span>
      </div>
    </article>
  );
}
