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
  // Refetch with data already on screen keeps the data (no skeleton flash,
  // no scroll jump while typing in search); skeleton/error only when empty.
  if (isLoading && isEmpty) return <Skeleton {...skeleton} />;
  if (error && isEmpty) return <ErrorState error={error} onRetry={onRetry} />;
  if (isEmpty) return <EmptyState {...empty} />;
  return children;
}
