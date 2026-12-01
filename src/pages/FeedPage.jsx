import PageHeader from '../components/PageHeader';
import Icon from '../components/Icon';
import Skeleton from '../components/Skeleton';
import { useAsync } from '../hooks/useAsync';
import { getFeed } from '../services/api';
import './FeedPage.css';

export default function FeedPage() {
  const { data: posts, isLoading } = useAsync(getFeed);

  return (
    <div className="page page--narrow">
      <PageHeader title="Feed" subtitle="Short reads picked for you, based on what you're working on." />

      {isLoading ? (
        <Skeleton count={3} height={130} />
      ) : (
        <div className="feed-list">
          {posts.map((post) => (
            <article key={post.id} className="card feed-post">
              <div className="feed-post__meta">
                <span className="tag">{post.tag}</span>
                <span className="muted">{post.readMinutes} min read</span>
              </div>
              <h2>{post.title}</h2>
              <p className="muted">{post.body}</p>
              <button className="feed-post__more">
                Ask about this <Icon name="arrowRight" size={16} />
              </button>
            </article>
          ))}
        </div>
      )}
    </div>
  );
}
