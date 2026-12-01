import PageHeader from '../components/PageHeader';
import Button from '../components/Button';
import Icon from '../components/Icon';
import Skeleton from '../components/Skeleton';
import { useAsync } from '../hooks/useAsync';
import { getSpaces } from '../services/api';
import './SpacesPage.css';

export default function SpacesPage() {
  const { data: spaces, isLoading } = useAsync(getSpaces);

  return (
    <div className="page">
      <PageHeader
        title="Spaces"
        subtitle="Little apps I built for you. Describe one and I'll make it."
        action={<Button variant="primary" icon={<Icon name="plus" size={18} />}>New space</Button>}
      />

      {isLoading ? (
        <Skeleton count={3} height={170} />
      ) : (
        <div className="spaces-grid">
          {spaces.map((space) => (
            <article key={space.id} className="space-card" style={{ '--space-accent': space.accent }}>
              <div className="space-card__preview">
                <span />
                <span />
                <span />
              </div>
              <div className="space-card__info">
                <h2>{space.name}</h2>
                <p className="muted">{space.description}</p>
              </div>
            </article>
          ))}
        </div>
      )}
    </div>
  );
}
