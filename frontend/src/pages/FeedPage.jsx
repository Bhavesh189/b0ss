import { useNavigate } from 'react-router-dom';
import AsyncContent from '../components/AsyncContent';
import Button from '../components/Button';
import Icon from '../components/Icon';
import PageHeader from '../components/PageHeader';
import { LIMITS, ROUTES } from '../config/app';
import { usePagedList } from '../hooks/usePagedList';
import { t } from '../i18n';
import { api } from '../services';
import { formatRelativeDate } from '../utils/date';
import './FeedPage.css';

export default function FeedPage() {
  const navigate = useNavigate();
  const feed = usePagedList((page) => api.feed.list({ ...page, limit: LIMITS.pageSize }), []);

  // Opens a new chat with the question already typed in
  const askAbout = (post) => navigate(ROUTES.home, { state: { draft: t('feed.askPrompt', { title: post.title }) } });

  return (
    <div className="page page--narrow">
      <PageHeader title={t('feed.title')} subtitle={t('feed.subtitle')} />

      <AsyncContent
        isLoading={feed.isLoading}
        error={feed.error && feed.items.length === 0 ? feed.error : null}
        onRetry={feed.reload}
        isEmpty={feed.items.length === 0}
        skeleton={{ count: 3, height: 180 }}
        empty={{ icon: 'feed', title: t('feed.emptyTitle'), description: t('feed.emptyBody') }}
      >
        <div className="stack stagger">
          {feed.items.map((post) => (
            <article key={post.id} className="card feed-post">
              <div className="feed-post__meta">
                <span className="tag">{post.tag}</span>
                <span>{formatRelativeDate(post.publishedAt)}</span>
                <span aria-hidden="true">·</span>
                <span>{t('feed.readTime', { minutes: post.readMinutes })}</span>
              </div>
              <h2 className="feed-post__title">{post.title}</h2>
              <p className="feed-post__body">{post.body}</p>
              <div className="feed-post__actions">
                <Button size="sm" variant="secondary" icon={<Icon name="chat" size={15} />} onClick={() => askAbout(post)}>
                  {t('feed.ask')}
                </Button>
              </div>
            </article>
          ))}
        </div>

        {feed.hasMore && (
          <div className="load-more">
            <Button variant="ghost" onClick={feed.loadMore} isLoading={feed.isLoadingMore}>
              {t('common.loadMore')}
            </Button>
          </div>
        )}
      </AsyncContent>
    </div>
  );
}
