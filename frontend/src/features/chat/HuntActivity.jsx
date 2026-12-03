import { useState } from 'react';
import Button from '../../components/Button';
import Icon from '../../components/Icon';
import { useToast } from '../../context/ToastContext';
import { t } from '../../i18n';
import { errorMessage } from '../../utils/errors';
import SecureCard from '../cards/SecureCard';
import { useAvatarSteps } from '../avatar';
import './HuntActivity.css';

/*
  What the server-side agent is doing in this hunt, shown just above the
  composer: small progress chips for jobs/sub-agents, and a card for every
  consequential action that is waiting for the user's decision.
  Renders nothing when there's nothing to show.
*/
export default function HuntActivity({ jobs, approvals: allApprovals, onDecide, onResolved, onLeaveQueue }) {
  const activeJobs = jobs.filter((job) => job.status !== 'done');
  const approvals = allApprovals.filter((approval) => !approval.status || approval.status === 'pending');
  const queue = useQueuePosition();
  if (!activeJobs.length && !approvals.length && !queue) return null;

  return (
    <div className="hunt-activity">
      {queue && <QueueNotice position={queue.position} onLeave={onLeaveQueue} />}
      {approvals.map((approval) =>
        approval.kind === 'connect' || approval.kind === 'vault' ? (
          <SecureCard key={approval.id} card={{ ...approval, approvalId: approval.id }} onResolved={() => onResolved?.(approval.id)} />
        ) : (
          <ApprovalCard key={approval.id} approval={approval} onDecide={onDecide} />
        ),
      )}
      {activeJobs.length > 0 && (
        <ul className="job-chips" aria-label={t('hunt.jobs')}>
          {activeJobs.map((job) => (
            <li key={job.id} className={`job-chip job-chip--${job.status ?? 'running'}`}>
              <span className="job-chip__dot" aria-hidden="true" />
              <span className="job-chip__name">{job.label ?? job.name}</span>
              {typeof job.progress === 'number' && <span className="job-chip__progress">{Math.round(job.progress * 100)}%</span>}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function ApprovalCard({ approval, onDecide }) {
  const toast = useToast();
  const [pending, setPending] = useState(null); // 'approve' | 'deny' | null

  const decide = async (decision) => {
    setPending(decision);
    try {
      await onDecide(approval.id, decision);
    } catch (error) {
      toast.error(errorMessage(error));
      setPending(null);
    }
  };

  return (
    <div className="approval-card" role="group" aria-label={t('hunt.approvalTitle')}>
      <Icon name="lock" size={16} className="approval-card__icon" />
      <div className="approval-card__body">
        <p className="approval-card__title">{approval.title ?? t('hunt.approvalTitle')}</p>
        {approval.description && <p className="approval-card__text">{approval.description}</p>}
      </div>
      <div className="approval-card__actions">
        <Button size="sm" variant="ghost" onClick={() => decide('deny')} isLoading={pending === 'deny'} disabled={Boolean(pending)}>
          {t('hunt.deny')}
        </Button>
        <Button size="sm" variant="primary" onClick={() => decide('approve')} isLoading={pending === 'approve'} disabled={Boolean(pending)}>
          {t('hunt.approve')}
        </Button>
      </div>
    </div>
  );
}

/**
 * The server runs one hunt at a time; others wait in a first-come line.
 * While this hunt is waiting, its newest step card is the queue card
 * ("Queued — position N", action `queue`), so read the position from there:
 * it survives a reload and counts down live.
 */
function useQueuePosition() {
  const steps = useAvatarSteps();
  const last = steps.at(-1);
  if (!last || last.status !== 'active' || last.action !== 'queue') return null;
  const position = Number(last.queue?.position ?? String(last.text).match(/(\d+)\s*$/)?.[1]);
  return Number.isFinite(position) && position > 0 ? { position } : null;
}

function QueueNotice({ position, onLeave }) {
  return (
    <div className="queue-notice" role="status" aria-live="polite">
      <span className="queue-notice__number" aria-hidden="true">
        {position}
      </span>
      <div className="queue-notice__body">
        <div className="queue-notice__title">{position === 1 ? t('hunt.queueNext') : t('hunt.queueTitle', { position })}</div>
        <div className="queue-notice__text">{t('hunt.queueText')}</div>
      </div>
      {onLeave && (
        <Button variant="ghost" size="sm" onClick={onLeave}>
          {t('hunt.queueStop')}
        </Button>
      )}
    </div>
  );
}
