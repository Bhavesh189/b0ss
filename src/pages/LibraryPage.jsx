import { useState } from 'react';
import PageHeader from '../components/PageHeader';
import Icon from '../components/Icon';
import Skeleton from '../components/Skeleton';
import { useAsync } from '../hooks/useAsync';
import { getLibrary } from '../services/api';
import './LibraryPage.css';

const typeLabels = {
  pdf: 'PDF',
  doc: 'DOC',
  sheet: 'XLS',
  slides: 'PPT',
  video: 'MP4',
};

export default function LibraryPage() {
  const { data: files, isLoading } = useAsync(getLibrary);
  const [query, setQuery] = useState('');

  const visibleFiles =
    files?.filter((file) => file.name.toLowerCase().includes(query.toLowerCase())) ?? [];

  return (
    <div className="page">
      <PageHeader title="Library" subtitle="Everything we've made together, in one place." />

      <label className="library-search">
        <Icon name="search" size={18} />
        <span className="visually-hidden">Search files</span>
        <input
          type="search"
          placeholder="Search files"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
        />
      </label>

      {isLoading ? (
        <Skeleton count={5} height={60} />
      ) : (
        <ul className="library-list">
          {visibleFiles.map((file) => (
            <li key={file.id} className="library-item">
              <span className={`library-item__badge library-item__badge--${file.type}`}>
                {typeLabels[file.type]}
              </span>
              <span className="library-item__name">{file.name}</span>
              <span className="library-item__size">{file.size}</span>
              <span className="library-item__date">{file.updatedLabel}</span>
            </li>
          ))}
          {visibleFiles.length === 0 && <li className="library-empty">No files match “{query}”.</li>}
        </ul>
      )}
    </div>
  );
}
