import * as Popover from '@radix-ui/react-popover';
import { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import Icon from '../components/Icon';
import { ROUTES } from '../config/app';
import { t } from '../i18n';
import { api } from '../services';
import { formatRelativeDate } from '../utils/date';
import './NotificationsBell.css';

// Light polling keeps the badge honest without a socket; the list itself reloads on open
const POLL_MS = 60_000;

/*
  Bell with an unread badge. Lists "hunt finished / failed" and similar
  notices from GET /notifications; opening a notice marks it read.
*/
export default function NotificationsBell({ className = '' }) {
  const [page, setPage] = useState({ items: [], unreadCount: 0 });
  const [isOpen, setIsOpen] = useState(false);

  const load = useCallback(() => {
    api.notifications
      .list({ limit: 20 })
      .then((result) => setPage({ items: result.items ?? [], unreadCount: result.unreadCount ?? 0 }))
      .catch(() => {}); // a missing badge is better than an error toast every minute
  }, []);

  useEffect(() => {
    load();
    const timer = setInterval(() => document.visibilityState === 'visible' && load(), POLL_MS);
    return () => clearInterval(timer);
  }, [load]);

  const markRead = (ids) => {
    setPage((current) => ({
      items: current.items.map((item) => (ids === 'all' || ids.includes(item.id) ? { ...item, read: true } : item)),
      unreadCount: ids === 'all' ? 0 : Math.max(0, current.unreadCount - ids.length),
    }));
    (ids === 'all' ? api.notifications.markAllRead() : api.notifications.markRead(ids)).catch(() => {});
  };

  const hasUnread = page.unreadCount > 0;

  return (
    <Popover.Root
      open={isOpen}
      onOpenChange={(open) => {
        setIsOpen(open);
        if (open) load();
      }}
    >
      <Popover.Trigger asChild>
        <button type="button" className={`icon-button bell ${className}`} aria-label={hasUnread ? t('notifications.labelUnread', { count: page.unreadCount }) : t('nav.notifications')}>
          <Icon name="bell" size={17} />
          {hasUnread && <span className="bell__badge" aria-hidden="true" />}
        </button>
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Content className="bell__panel" align="start" sideOffset={8} collisionPadding={12}>
          <div className="bell__head">
            <span className="bell__title">{t('nav.notifications')}</span>
            {hasUnread && (
              <button type="button" className="bell__mark" onClick={() => markRead('all')}>
                {t('notifications.markAll')}
              </button>
            )}
          </div>
          {page.items.length === 0 ? (
            <div className="bell__empty">
              <Icon name="bell" size={18} />
              <p>{t('notifications.empty')}</p>
            </div>
          ) : (
            <ul className="bell__list">
              {page.items.map((item) => (
                <li key={item.id}>
                  <Link
                    to={item.chatId ? ROUTES.chat(item.chatId) : ROUTES.home}
                    className={`bell__item ${item.read ? '' : 'bell__item--unread'}`}
                    onClick={() => {
                      if (!item.read) markRead([item.id]);
                      setIsOpen(false);
                    }}
                  >
                    <Icon name={item.type === 'hunt_failed' ? 'alert' : 'check'} size={15} className={`bell__icon bell__icon--${item.type}`} />
                    <span className="bell__text">
                      <span className="bell__item-title">{item.title}</span>
                      <span className="bell__time">{formatRelativeDate(item.createdAt)}</span>
                    </span>
                  </Link>
                </li>
              ))}
            </ul>
          )}
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}
