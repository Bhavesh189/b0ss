import { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import AsyncContent from '../components/AsyncContent';
import Button from '../components/Button';
import Icon from '../components/Icon';
import PageHeader from '../components/PageHeader';
import { ROUTES } from '../config/app';
import { useChats } from '../context/ChatsContext';
import { useToast } from '../context/ToastContext';
import { queueFirstMessage } from '../features/chat/outbox';
import { useAsync } from '../hooks/useAsync';
import { t } from '../i18n';
import { api } from '../services';
import { errorMessage } from '../utils/errors';
import './IdeasPage.css';

export default function IdeasPage() {
  const navigate = useNavigate();
  const toast = useToast();
  const chats = useChats();
  const ideas = useAsync(() => api.ideas.list(), []);
  const [busyId, setBusyId] = useState(null);

  const removeIdea = (ideaId) => ideas.setData((current) => current.filter((idea) => idea.id !== ideaId));

  const build = async (idea) => {
    setBusyId(idea.id);
    try {
      const { chat, prompt } = await api.ideas.build(idea.id);
      chats.upsert(chat);
      if (prompt) queueFirstMessage(chat.id, { content: prompt });
      navigate(ROUTES.chat(chat.id));
    } catch (error) {
      toast.error(errorMessage(error));
      setBusyId(null);
    }
  };

  const dismiss = async (idea) => {
    setBusyId(idea.id);
    try {
      await api.ideas.dismiss(idea.id);
      removeIdea(idea.id);
      toast.show(t('ideas.dismissed'));
    } catch (error) {
      toast.error(errorMessage(error));
    } finally {
      setBusyId(null);
    }
  };

  return (
    <div className="page">
      <PageHeader title={t('ideas.title')} subtitle={t('ideas.subtitle')} />

      <AsyncContent
        isLoading={ideas.isLoading}
        error={ideas.error}
        onRetry={ideas.reload}
        isEmpty={ideas.data?.length === 0}
        skeleton={{ count: 4, height: 190, layout: 'grid' }}
        empty={{ icon: 'idea', title: t('ideas.emptyTitle'), description: t('ideas.emptyBody') }}
      >
        <div className="grid stagger">
          {ideas.data?.map((idea) => (
            <article key={idea.id} className="card card--interactive idea-card">
              <div className="idea-card__icon" aria-hidden="true">
                <Icon name="sparkle" size={20} />
              </div>
              {idea.category && <span className="idea-card__category">{idea.category}</span>}
              <h2 className="idea-card__title">{idea.title}</h2>
              <p className="idea-card__description">{idea.description}</p>
              <div className="idea-card__actions">
                <Button size="sm" variant="primary" onClick={() => build(idea)} isLoading={busyId === idea.id} disabled={busyId !== null}>
                  {t('ideas.build')}
                </Button>
                <Button size="sm" variant="ghost" onClick={() => dismiss(idea)} disabled={busyId !== null}>
                  {t('ideas.dismiss')}
                </Button>
              </div>
            </article>
          ))}
        </div>
      </AsyncContent>
    </div>
  );
}
