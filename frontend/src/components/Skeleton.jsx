import { t } from '../i18n';
import './Skeleton.css';

/*
  Placeholder blocks shown while data loads.
  layout: 'list' (stacked rows) or 'grid' (cards).
*/
export default function Skeleton({ count = 3, height = 72, layout = 'list', minWidth = 280 }) {
  return (
    <div
      className={layout === 'grid' ? 'grid' : 'skeleton-list'}
      style={{ '--grid-min': `${minWidth}px` }}
      aria-busy="true"
      aria-label={t('common.loading')}
      role="status"
    >
      {Array.from({ length: count }, (_, index) => (
        <div key={index} className="skeleton" style={{ height, animationDelay: `${index * 90}ms` }} />
      ))}
    </div>
  );
}
