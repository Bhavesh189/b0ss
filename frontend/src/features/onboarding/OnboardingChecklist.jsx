import { useRef } from 'react';
import { useNavigate } from 'react-router-dom';
import Icon from '../../components/Icon';
import { useAuth } from '../../context/AuthContext';
import { toast } from '../../context/ToastContext';
import { useAsync } from '../../hooks/useAsync';
import { t } from '../../i18n';
import { api } from '../../services';
import { errorMessage } from '../../utils/errors';
import { onboardingState } from './onboardingState';
import { ONBOARDING_STEP_ICONS, stepDestination } from './steps';
import './OnboardingChecklist.css';

/*
  First-run setup on Home: one next step at a time (ek-action), not the whole
  checklist. Done-state comes from the server (real account data, never
  hardcoded); it hides itself once everything is done. Dismissing it is per
  user and reversible with the small link that takes its place.
*/
export default function OnboardingChecklist() {
  const { user } = useAuth();
  const navigate = useNavigate();
  const state = useAsync(() => api.onboarding.get().catch(() => null), []);
  const busy = useRef(false);
  const data = onboardingState(state.data);

  if (!data || data.complete) return null;

  const setDismissed = async (dismissed) => {
    if (busy.current) return;
    busy.current = true;
    try {
      const next = await api.onboarding.dismiss(dismissed);
      // A junk answer must not blank or falsely complete the checklist;
      // keep showing the last good state instead.
      if (onboardingState(next)) state.setData(next);
    } catch (error) {
      toast.error(errorMessage(error));
    } finally {
      busy.current = false;
    }
  };

  if (data.dismissed) {
    return (
      <button type="button" className="onboarding__reshow" onClick={() => setDismissed(false)}>
        {t('onboarding.showAgain')}
      </button>
    );
  }

  const go = (step) => {
    const destination = stepDestination(step.id, { isGuest: Boolean(user?.isGuest) });
    if (destination === 'composer') {
      document.getElementById('composer-input')?.focus({ preventScroll: true });
    } else if (destination) {
      navigate(destination);
    }
  };

  return (
    <section className="onboarding" aria-labelledby="onboarding-title">
      <div className="onboarding__head">
        <h2 id="onboarding-title" className="onboarding__title">
          {t('onboarding.title')}
        </h2>
        <span className="onboarding__progress">{t('onboarding.progress', { done: data.doneCount, total: data.total })}</span>
        <button type="button" className="onboarding__dismiss" onClick={() => setDismissed(true)} aria-label={t('onboarding.dismiss')}>
          <Icon name="close" size={14} />
        </button>
      </div>
      <ul className="onboarding__steps">
        {[data.nextStep].map((step) => {
          const keys = `onboarding.${step.id}`;
          const destination = step.done ? null : stepDestination(step.id, { isGuest: Boolean(user?.isGuest) });
          return (
            <li key={step.id} className="onboarding__step">
              <span className={step.done ? 'onboarding__mark onboarding__mark--done' : 'onboarding__mark'} aria-hidden="true">
                <Icon name={step.done ? 'check' : ONBOARDING_STEP_ICONS[step.id]} size={14} />
              </span>
              <span className="onboarding__text">
                <span className="onboarding__step-title">{t(`${keys}.title`)}</span>
                <span className="onboarding__step-hint">{t(`${keys}.hint`)}</span>
              </span>
              {destination && (
                <button type="button" className="onboarding__action" onClick={() => go(step)}>
                  {t(`${keys}.action`)}
                  <Icon name="arrowRight" size={13} />
                </button>
              )}
            </li>
          );
        })}
      </ul>
    </section>
  );
}
