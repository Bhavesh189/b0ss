import { useCallback, useEffect, useRef, useState } from 'react';
import AsyncContent from '../../components/AsyncContent';
import Button from '../../components/Button';
import Icon from '../../components/Icon';
import IconButton from '../../components/IconButton';
import { useToast } from '../../context/ToastContext';
import { t } from '../../i18n';
import { api } from '../../services';
import { formatRelativeDate } from '../../utils/date';
import { errorMessage } from '../../utils/errors';
import { formatBytes } from '../../utils/format';
import { goToSafeUrl } from '../../utils/url';
import PreviewModal from './PreviewModal';
import { workspaceRows, crumbRows, countOrZero } from './fileRows';
import './AllFilesView.css';

const PAGE_SIZE = 100;
const KIND_BADGES = Object.assign(Object.create(null), { pdf: 'PDF', doc: 'DOC', sheet: 'XLS', slides: 'PPT', video: 'VID', image: 'IMG', audio: 'AUD', other: 'FILE' });

// Workspace files are addressed by path, not Library id
const workspaceLoaders = {
  url: (file) => api.library.getWorkspaceDownloadUrl(file.path),
  text: (file) => api.library.previewWorkspace(file.path),
};

/*
  Library -> All files: the agent's whole workspace on the server (what it
  downloaded, wrote or was given), browsed folder by folder. Read-only:
  open a folder, go back with the breadcrumbs, preview or download a file.
*/
export default function AllFilesView({ initialPath = '', highlightPath = '' }) {
  const toast = useToast();
  // initialPath / highlightPath: opened from a chat file chip ("Open in Library")
  const [path, setPath] = useState(initialPath);
  const [state, setState] = useState({ isLoading: true, error: null, items: [], breadcrumbs: [], nextCursor: null, total: 0 });
  const [isLoadingMore, setIsLoadingMore] = useState(false);
  const [previewFile, setPreviewFile] = useState(null);

  const load = useCallback(() => {
    let active = true;
    setState((current) => ({ ...current, isLoading: true, error: null }));
    api.library
      .listWorkspace({ path, limit: PAGE_SIZE })
      .then((page) => active && setState({ isLoading: false, error: null, items: Array.isArray(page?.items) ? page.items : [], breadcrumbs: Array.isArray(page?.breadcrumbs) ? page.breadcrumbs : [], nextCursor: typeof page?.nextCursor === 'string' ? page.nextCursor : null, total: countOrZero(page?.total) }))
      .catch((error) => active && setState({ isLoading: false, error, items: [], breadcrumbs: [], nextCursor: null, total: 0 }));
    return () => {
      active = false;
    };
  }, [path]);

  useEffect(load, [load]);

  const loadMore = async () => {
    setIsLoadingMore(true);
    try {
      const page = await api.library.listWorkspace({ path, cursor: state.nextCursor, limit: PAGE_SIZE });
      setState((current) => ({ ...current, items: [...current.items, ...(Array.isArray(page?.items) ? page.items : [])], nextCursor: typeof page?.nextCursor === 'string' ? page.nextCursor : null }));
    } catch (error) {
      toast.error(errorMessage(error));
    } finally {
      setIsLoadingMore(false);
    }
  };

  const download = (file) =>
    api.library
      .getWorkspaceDownloadUrl(file.path)
      .then(({ url }) => goToSafeUrl(url))
      .catch((error) => toast.error(errorMessage(error)));

  // Coerced before render (fileRows): junk rows/crumbs can never crash
  // the list or reach React as a child.
  const items = workspaceRows(state.items);
  const coercedCrumbs = crumbRows(state.breadcrumbs);
  const crumbs = coercedCrumbs.length ? coercedCrumbs : [{ key: 'root', name: 'workspace', path: '' }];

  return (
    <div className="all-files">
      <nav className="all-files__crumbs" aria-label={t('library.allFiles.breadcrumbs')}>
        <ol>
          {crumbs.map((crumb, index) => {
            const isLast = index === crumbs.length - 1;
            const label = crumb.path === '' ? t('library.allFiles.root') : crumb.name;
            return (
              <li key={crumb.key}>
                {index > 0 && <Icon name="chevronRight" size={14} className="all-files__sep" />}
                {isLast ? (
                  <span className="all-files__crumb all-files__crumb--current" aria-current="page">
                    {label}
                  </span>
                ) : (
                  <button type="button" className="all-files__crumb" onClick={() => setPath(crumb.path)}>
                    {label}
                  </button>
                )}
              </li>
            );
          })}
        </ol>
        {!state.isLoading && !state.error && <span className="all-files__count">{t('library.allFiles.items', { count: state.total })}</span>}
      </nav>

      <AsyncContent
        isLoading={state.isLoading}
        error={state.error}
        onRetry={load}
        isEmpty={items.length === 0}
        skeleton={{ count: 5, height: 56 }}
        empty={path ? { icon: 'folder', title: t('library.allFiles.emptyFolder') } : { icon: 'library', title: t('library.allFiles.emptyTitle'), description: t('library.allFiles.emptyBody') }}
      >
        <ul className="library-list">
          {items.map((item) =>
            item.type === 'dir' ? (
              <FolderRow key={item.key} item={item} onOpen={() => setPath(item.path)} />
            ) : (
              <WorkspaceFileRow key={item.key} item={item} isHighlighted={Boolean(item.path) && item.path === highlightPath} onPreview={setPreviewFile} onDownload={download} />
            ),
          )}
        </ul>
        {state.nextCursor && (
          <div className="load-more">
            <Button variant="ghost" onClick={loadMore} isLoading={isLoadingMore}>
              {t('common.loadMore')}
            </Button>
          </div>
        )}
      </AsyncContent>

      <PreviewModal file={previewFile} onClose={() => setPreviewFile(null)} onDownload={download} loaders={workspaceLoaders} />
    </div>
  );
}

function FolderRow({ item, onOpen }) {
  return (
    <li className="library-item all-files__folder">
      <span className="library-item__badge all-files__folder-badge" aria-hidden="true">
        <Icon name="folder" size={18} />
      </span>
      <span className="library-item__main">
        <button type="button" className="library-item__name library-item__name--button" disabled={!item.path} onClick={onOpen}>
          {item.name}
        </button>
        <span className="library-item__meta">
          {t('library.allFiles.folder')}
          {item.updatedAt && ` · ${formatRelativeDate(item.updatedAt)}`}
        </span>
      </span>
      <Icon name="chevronRight" size={16} className="all-files__chevron" />
    </li>
  );
}

function WorkspaceFileRow({ item, isHighlighted = false, onPreview, onDownload }) {
  // item is a coerced workspaceRow: kind whitelisted, name/label strings.
  // Without a usable path the row stays listed but its actions are off.
  const kind = item.kind;
  const usable = Boolean(item.path);
  // The file a chat chip linked to: scrolled into view and marked once
  const rowRef = useRef(null);
  useEffect(() => {
    if (isHighlighted) rowRef.current?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  }, [isHighlighted]);
  // Uploads are stored under an id; show the name the user gave them
  const title = item.label || item.name;
  const file = { ...item, name: title };
  return (
    <li ref={rowRef} className={`library-item ${isHighlighted ? 'all-files__row--linked' : ''}`} aria-current={isHighlighted ? 'true' : undefined}>
      <span className="library-item__badge" style={{ '--badge-color': `var(--file-${kind})` }} aria-hidden="true">
        {KIND_BADGES[kind]}
      </span>
      <span className="library-item__main">
        {item.previewable && usable ? (
          <button type="button" className="library-item__name library-item__name--button" onClick={() => onPreview(file)}>
            {title}
          </button>
        ) : (
          <span className="library-item__name">{title}</span>
        )}
        <span className="library-item__meta">
          {item.label && <span className="all-files__real-name">{item.name}</span>}
          {formatBytes(item.size)}
          {item.updatedAt && ` · ${formatRelativeDate(item.updatedAt)}`}
        </span>
      </span>
      {item.previewable && usable && <IconButton className="library-item__preview" icon="file" size={16} label={t('library.preview', { name: title })} onClick={() => onPreview(file)} />}
      <IconButton icon="download" size={16} label={t('library.download', { name: title })} disabled={!usable} onClick={() => onDownload(item)} />
    </li>
  );
}
