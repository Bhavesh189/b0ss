import { useNavigate } from 'react-router-dom';
import PageHeader from '../components/PageHeader';
import Button from '../components/Button';
import Skeleton from '../components/Skeleton';
import { useAsync } from '../hooks/useAsync';
import { getIdeas } from '../services/api';
import './IdeasPage.css';

export default function IdeasPage() {
  const navigate = useNavigate();
  const { data: ideas, isLoading } = useAsync(getIdeas);

  return (
    <div className="page">
      <PageHeader title="Ideas" subtitle="Things I could set up for you. Pick one and I'll build it." />

      {isLoading ? (
        <Skeleton count={4} height={140} />
      ) : (
        <div className="ideas-grid">
          {ideas.map((idea) => (
            <article key={idea.id} className="card idea-card">
              <span className="tag">{idea.category}</span>
              <h2>{idea.title}</h2>
              <p className="muted">{idea.description}</p>
              <div className="idea-card__actions">
                <Button variant="primary" onClick={() => navigate('/chat/new')}>
                  Build it
                </Button>
                <Button variant="ghost">Not now</Button>
              </div>
            </article>
          ))}
        </div>
      )}
    </div>
  );
}
