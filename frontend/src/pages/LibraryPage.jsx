import { useEffect, useRef, useState } from 'react';
import AsyncContent from '../components/AsyncContent';
import Button from '../components/Button';
import Icon from '../components/Icon';
import IconButton from '../components/IconButton';
import Modal from '../components/Modal';
import PageHeader from '../components/PageHeader';
import { LIMITS } from '../config/app';
import { useToast } from '../context/ToastContext';
import { usePagedList } from '../hooks/usePagedList';
import { t } from '../i18n';
import { api } from '../services';
import { formatRelativeDate } from '../utils/date';
import { errorMessage } from '../utils/errors';
import { goToSafeUrl } from '../utils/url';
import { formatBytes } from '../utils/format';
import './LibraryPage.css';

const SEARCH_DELAY_MS = 300;

// Short badge text per file kind; the colour comes from --file-<kind> in CSS
const KIND_BADGES = { pdf: 'PDF', doc: 'DOC', sheet: 'XLS', slides: 'PPT', video: 'VID', image: 'IMG', audio: 'AUD', other: 'FILE' };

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
  const searchQuery = useDebouncedValue(query.trim(), SEARCH_DELAY_MS);

  const files = usePagedList((page) => api.library.list({ ...page, query: searchQuery, limit: LIMITS.pageSize }), [searchQuery]);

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
          files.setItems((current) => [uploaded, ...current]);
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
      files.setItems((current) => current.filter((file) => file.id !== fileToDelete.id));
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

      <label className="library-search">
        <Icon name="search" size={18} />
        <span className="visually-hidden">{t('library.search')}</span>
        <input type="search" placeholder={t('library.search')} value={query} onChange={(event) => setQuery(event.target.value)} />
      </label>

      {uploads.length > 0 && (
        <ul className="library-uploads" aria-live="polite">
          {uploads.map((item) => (
            <li key={item.key} className="library-upload">
              <span className="library-upload__name">{item.name}</span>
              <span className="library-upload__bar" role="progressbar" aria-valuenow={Math.round(item.progress * 100)} aria-valuemin={0} aria-valuemax={100} aria-label={t('chat.uploading')}>
                <span style={{ width: `${item.progress * 100}%` }} />
              </span>
            </li>
          ))}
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
        <ul className="library-list">
          {files.items.map((file) => (
            <li key={file.id} className="library-item">
              <span className="library-item__badge" style={{ '--badge-color': `var(--file-${KIND_BADGES[file.kind] ? file.kind : 'other'})` }} aria-hidden="true">
                {KIND_BADGES[file.kind] ?? KIND_BADGES.other}
              </span>
              <span className="library-item__main">
                <span className="library-item__name">{file.name}</span>
                <span className="library-item__meta">
                  {file.source === 'agent' && <span className="tag">{t('library.fromAgent')}</span>}
                  {formatBytes(file.size)} · {formatRelativeDate(file.updatedAt)}
                </span>
              </span>
              <IconButton icon="download" size={16} label={t('library.download', { name: file.name })} onClick={() => download(file)} />
              <IconButton icon="trash" size={16} label={t('library.deleteFile', { name: file.name })} onClick={() => setFileToDelete(file)} />
            </li>
          ))}
        </ul>

        {files.hasMore && (
          <div className="load-more">
            <Button variant="ghost" onClick={files.loadMore} isLoading={files.isLoadingMore}>
              {t('common.loadMore')}
            </Button>
          </div>
        )}
      </AsyncContent>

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
