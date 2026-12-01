import Skeleton from './Skeleton';
import { EmptyState, ErrorState } from './StateMessage';

/*
  Picks the right state for a data screen:
    loading -> skeleton, error -> error with retry, empty -> empty state, else children.

  <AsyncContent isLoading={...} error={...} onRetry={reload} isEmpty={!items.length}
                skeleton={{ count: 3, height: 140 }} empty={{ title, description, action }}>
    ...
  </AsyncContent>
*/
export default function AsyncContent({ isLoading, error, onRetry, isEmpty, skeleton, empty, children }) {
  if (isLoading) return <Skeleton {...skeleton} />;
  if (error) return <ErrorState error={error} onRetry={onRetry} />;
  if (isEmpty) return <EmptyState {...empty} />;
  return children;
}
