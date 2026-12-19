import { useEffect, useMemo, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { useChats } from '../context/ChatsContext';
import AsyncContent from '../components/AsyncContent';
import Button from '../components/Button';
import Icon from '../components/Icon';
import IconButton from '../components/IconButton';
import Modal from '../components/Modal';
import AllFilesView from '../features/library/AllFilesView';
import PreviewModal from '../features/library/PreviewModal';
import PageHeader from '../components/PageHeader';
import { LIMITS, ROUTES } from '../config/app';
import { useToast } from '../context/ToastContext';
import { usePagedList } from '../hooks/usePagedList';
import { t } from '../i18n';
import { api } from '../services';
import { formatRelativeDate } from '../utils/date';
import { errorMessage } from '../utils/errors';
import { goToSafeUrl } from '../utils/url';
import { formatBytes } from '../utils/format';
import { displayChatTitle } from '../features/chat/chatTitle';
import { fileRows, groupFiles, prependFile, removeFile } from '../features/library/fileRows';
import './LibraryPage.css';
import { handleTabListKeyDown } from '../utils/tabKeys';

const SEARCH_DELAY_MS = 300;
const CATEGORIES = ['all', 'report', 'log', 'screenshot', 'image', 'export', 'evidence', 'note'];

// Short badge text per file kind; the colour comes from --file-<kind> in CSS
const KIND_BADGES = Object.assign(Object.create(null), { pdf: 'PDF', doc: 'DOC', sheet: 'XLS', slides: 'PPT', video: 'VID', image: 'IMG', audio: 'AUD', other: 'FILE' });

function useDebouncedValue(value, delayMs) {
  const [debounced, setDebounced] = useState(value);
  useEffect(() => {
    const timer = setTimeout(() => setDebounced(value), delayMs);
    return () => clearTimeout(timer);
  }, [value, delayMs]);
  return debounced;
}

/*
  Files live in private storage. The API hands out a short-lived signed URL
  per download (GET /files/:id/download), so links are never stored or
  shared.
*/
async function openDownload(fileId) {
  const { url } = await api.library.getDownloadUrl(fileId);
  goToSafeUrl(url);
}

export default function LibraryPage() {
  const toast = useToast();
  const fileInputRef = useRef(null);
  const [query, setQuery] = useState('');
  const [uploads, setUploads] = useState([]); // { key, name, progress }
  const [fileToDelete, setFileToDelete] = useState(null);
  const [isDeleting, setIsDeleting] = useState(false);
  const [category, setCategory] = useState('all');
  const [grouped, setGrouped] = useState(true);
  const [previewFile, setPreviewFile] = useState(null);
  // 'library' = what B0SS shared + uploads; 'all' = the whole agent workspace.
  // Deep link from a chat file chip: /library?view=all&path=<folder>&file=<file path>
  const [searchParams] = useSearchParams();
  const linkedFolder = searchParams.get('path') ?? '';
  const linkedFile = searchParams.get('file') ?? '';
  const [view, setView] = useState(searchParams.get('view') === 'all' ? 'all' : 'library');
  const searchQuery = useDebouncedValue(query.trim(), SEARCH_DELAY_MS);
  const chats = useChats();

  const files = usePagedList(
    (page) => api.library.list({ ...page, query: searchQuery, category: category === 'all' ? undefined : category, limit: LIMITS.pageSize }),
    [searchQuery, category],
  );

  // Rows are coerced before render (fileRows): a junk payload row can
  // never crash grouping or reach React as a child. Files grouped by
  // the hunt that made them (hunt groups first); uploads last.
  const rows = useMemo(() => fileRows(files.items), [files.items]);
  const groups = useMemo(
    () =>
      groupFiles(rows, chats.items).map((group) => ({
        ...group,
        title:
          group.bucket === 'hunt'
            ? displayChatTitle(group.title) || t('library.unknownHunt')
            : group.bucket === 'uploads'
              ? t('library.uploads')
              : t('library.otherFiles'),
      })),
    [rows, chats.items],
  );

  const upload = (fileList) => {
    Array.from(fileList ?? []).forEach((file) => {
      if (file.size > LIMITS.attachmentMaxBytes) {
        toast.error(t('chat.fileTooBig', { name: file.name, max: formatBytes(LIMITS.attachmentMaxBytes) }));
        return;
      }
      const key = `${file.name}-${Date.now()}-${Math.random()}`;
      setUploads((current) => [...current, { key, name: file.name, progress: 0 }]);

      api.library
        .upload(file, {
          onProgress: (progress) => setUploads((current) => current.map((item) => (item.key === key ? { ...item, progress } : item))),
        })
        .then((uploaded) => {
          files.setItems((current) => prependFile(current, uploaded));
          toast.success(t('library.uploaded', { name: file.name }));
        })
        .catch(() => toast.error(t('chat.uploadFailed', { name: file.name })))
        .finally(() => setUploads((current) => current.filter((item) => item.key !== key)));
    });
  };

  const download = (file) => openDownload(file.id).catch((error) => toast.error(errorMessage(error)));

  const confirmDelete = async () => {
    setIsDeleting(true);
    try {
      await api.library.remove(fileToDelete.id);
      files.setItems((current) => removeFile(current, fileToDelete.id));
      toast.success(t('library.deleted'));
      setFileToDelete(null);
    } catch (error) {
      toast.error(errorMessage(error));
    } finally {
      setIsDeleting(false);
    }
  };

  const uploadButton = (
    <Button variant="primary" icon={<Icon name="upload" size={17} />} onClick={() => fileInputRef.current?.click()}>
      {t('library.upload')}
    </Button>
  );

  return (
    <div className="page">
      <PageHeader title={t('library.title')} subtitle={t('library.subtitle')} action={uploadButton} />
      <input
        ref={fileInputRef}
        type="file"
        multiple
        hidden
        onChange={(event) => {
          upload(event.target.files);
          event.target.value = '';
        }}
      />

      <div className="segmented library-views" role="tablist" onKeyDown={handleTabListKeyDown} aria-label={t('library.title')}>
        {['library', 'all'].map((v) => (
          <button key={v} type="button" role="tab" className="segmented__item" aria-selected={view === v} onClick={() => setView(v)}>
            {t(v === 'all' ? 'library.views.allFiles' : 'library.views.library')}
          </button>
        ))}
      </div>

      {view === 'all' && <AllFilesView key={`${linkedFolder}|${linkedFile}`} initialPath={linkedFolder} highlightPath={linkedFile} />}

      {view === 'library' && (
        <>
          <div className="library-toolbar">
            <label className="library-search">
              <Icon name="search" size={18} />
              <span className="visually-hidden">{t('library.search')}</span>
              <input type="search" placeholder={t('library.search')} value={query} onChange={(event) => setQuery(event.target.value)} />
            </label>
            <div className="segmented library-group-toggle" role="group" aria-label={t('library.group.hunt')}>
              <button type="button" className="segmented__item" aria-pressed={grouped} onClick={() => setGrouped(true)}>
                {t('library.group.hunt')}
              </button>
              <button type="button" className="segmented__item" aria-pressed={!grouped} onClick={() => setGrouped(false)}>
                {t('library.group.all')}
              </button>
            </div>
          </div>

          <div className="library-chips" role="tablist" onKeyDown={handleTabListKeyDown} aria-label={t('library.search')}>
            {CATEGORIES.map((c) => (
              <button key={c} type="button" role="tab" aria-selected={category === c} className="library-chip" onClick={() => setCategory(c)}>
                {t(`library.categories.${c}`)}
              </button>
            ))}
          </div>

          {uploads.length > 0 && (
            <ul className="library-uploads" aria-live="polite">
              {uploads.map((item) => {
                const pct = Number.isFinite(item.progress) ? Math.min(100, Math.max(0, Math.round(item.progress * 100))) : 0;
                return (
                  <li key={item.key} className="library-upload">
                    <span className="library-upload__name">{item.name}</span>
                    <span className="library-upload__bar" role="progressbar" aria-valuenow={pct} aria-valuemin={0} aria-valuemax={100} aria-label={t('chat.uploading')}>
                      <span style={{ width: `${pct}%` }} />
                    </span>
                  </li>
                );
              })}
            </ul>
          )}

          <AsyncContent
            isLoading={files.isLoading}
            error={files.error && files.items.length === 0 ? files.error : null}
            onRetry={files.reload}
            isEmpty={files.items.length === 0}
            skeleton={{ count: 5, height: 64 }}
            empty={
              searchQuery
                ? { icon: 'search', title: t('library.noMatch', { query: searchQuery }) }
                : { icon: 'library', title: t('library.emptyTitle'), description: t('library.emptyBody'), action: uploadButton }
            }
          >
            {(grouped ? groups : [{ key: 'all', title: null, files: rows }]).map((group) => (
              <section key={group.key} className="library-group" aria-label={group.title ?? t('library.group.all')}>
                {group.title && (
                  <header className="library-group__head">
                    <h2 className="library-group__title">{group.title}</h2>
                    <span className="library-group__count">{t('library.files', { count: group.files.length })}</span>
                    {group.chatId && (
                      <Link className="library-group__link" to={ROUTES.chat(group.chatId)}>
                        {t('library.openHunt')}
                      </Link>
                    )}
                  </header>
                )}
                <ul className="library-list">
                  {group.files.map((file) => (
                    <FileRow key={file.key} file={file} onPreview={setPreviewFile} onDownload={download} onDelete={setFileToDelete} />
                  ))}
                </ul>
              </section>
            ))}

            {files.hasMore && (
              <div className="load-more">
                <Button variant="ghost" onClick={files.loadMore} isLoading={files.isLoadingMore}>
                  {t('common.loadMore')}
                </Button>
              </div>
            )}
          </AsyncContent>
        </>
      )}

      <PreviewModal file={previewFile} onClose={() => setPreviewFile(null)} onDownload={download} />

      <Modal
        isOpen={Boolean(fileToDelete)}
        onClose={() => setFileToDelete(null)}
        title={t('library.deleteFile', { name: fileToDelete?.name ?? '' })}
        size="sm"
        footer={
          <>
            <Button variant="ghost" onClick={() => setFileToDelete(null)}>
              {t('common.cancel')}
            </Button>
            <Button variant="danger" onClick={confirmDelete} isLoading={isDeleting}>
              {t('common.delete')}
            </Button>
          </>
        }
      />
    </div>
  );
}

function FileRow({ file, onPreview, onDownload, onDelete }) {
  // file is a coerced fileRow: kind/category whitelisted, name a string.
  // Without a usable id the row stays listed but its actions are off,
  // so junk never reaches the download/delete API.
  const usable = Boolean(file.id);
  return (
    <li className="library-item">
      <span className="library-item__badge" style={{ '--badge-color': `var(--file-${file.kind})` }} aria-hidden="true">
        {KIND_BADGES[file.kind]}
      </span>
      <span className="library-item__main">
        {file.previewable && usable ? (
          <button type="button" className="library-item__name library-item__name--button" onClick={() => onPreview(file)}>
            {file.name}
          </button>
        ) : (
          <span className="library-item__name">{file.name}</span>
        )}
        <span className="library-item__meta">
          {file.source === 'agent' && <span className="tag">{t('library.fromAgent')}</span>}
          {file.category && file.category !== 'file' && <span className="library-item__cat">{t(`library.categories.${file.category}`)}</span>}
          {formatBytes(file.size)} · {formatRelativeDate(file.updatedAt)}
        </span>
      </span>
      {file.previewable && usable && <IconButton className="library-item__preview" icon="file" size={16} label={t('library.preview', { name: file.name })} onClick={() => onPreview(file)} />}
      <IconButton icon="download" size={16} label={t('library.download', { name: file.name })} disabled={!usable} onClick={() => onDownload(file)} />
      <IconButton icon="trash" size={16} label={t('library.deleteFile', { name: file.name })} disabled={!usable} onClick={() => onDelete(file)} />
    </li>
  );
}
