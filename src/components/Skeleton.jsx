import './Skeleton.css';

// Grey placeholder blocks shown while a page is loading.
export default function Skeleton({ count = 3, height = 72 }) {
  return (
    <div className="skeleton-list" aria-busy="true" aria-label="Loading">
      {Array.from({ length: count }, (_, index) => (
        <div key={index} className="skeleton" style={{ height }} />
      ))}
    </div>
  );
}
