import { useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import Markdown from '../components/markdown/Markdown';
import Spinner from '../components/Spinner';
import { useChats } from '../context/ChatsContext';
import AsyncContent from '../components/AsyncContent';
import Button from '../components/Button';
import Icon from '../components/Icon';
import IconButton from '../components/IconButton';
import Modal from '../components/Modal';
import PageHeader from '../components/PageHeader';
import { LIMITS, ROUTES } from '../config/app';
import { useToast } from '../context/ToastContext';
import { usePagedList } from '../hooks/usePagedList';
import { t } from '../i18n';
import { api } from '../services';
import { formatRelativeDate } from '../utils/date';
import { errorMessage } from '../utils/errors';
import { goToSafeUrl, safeUrl } from '../utils/url';
import { formatBytes } from '../utils/format';
import './LibraryPage.css';

const SEARCH_DELAY_MS = 300;
const CATEGORIES = ['all', 'report', 'log', 'screenshot', 'image', 'export', 'evidence', 'note'];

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
  const [category, setCategory] = useState('all');
  const [grouped, setGrouped] = useState(true);
  const [previewFile, setPreviewFile] = useState(null);
  const searchQuery = useDebouncedValue(query.trim(), SEARCH_DELAY_MS);
  const chats = useChats();

  const files = usePagedList(
    (page) => api.library.list({ ...page, query: searchQuery, category: category === 'all' ? undefined : category, limit: LIMITS.pageSize }),
    [searchQuery, category],
  );

  // Files grouped by the hunt that made them (newest group first); uploads last.
  const groups = useMemo(() => {
    const titles = new Map((chats.items ?? []).map((c) => [c.id, c.title]));
    const byKey = new Map();
    for (const file of files.items) {
      const key = file.chatId ? `hunt:${file.chatId}` : file.source === 'agent' ? 'other' : 'uploads';
      if (!byKey.has(key)) {
        const title = file.chatId ? titles.get(file.chatId) || t('library.unknownHunt') : key === 'uploads' ? t('library.uploads') : t('library.otherFiles');
        byKey.set(key, { key, chatId: file.chatId ?? null, title, files: [] });
      }
      byKey.get(key).files.push(file);
    }
    const list = [...byKey.values()];
    return [...list.filter((g) => g.chatId), ...list.filter((g) => !g.chatId)];
  }, [files.items, chats.items]);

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

      <div className="library-chips" role="tablist" aria-label={t('library.search')}>
        {CATEGORIES.map((c) => (
          <button key={c} type="button" role="tab" aria-selected={category === c} className="library-chip" onClick={() => setCategory(c)}>
            {t(`library.categories.${c}`)}
          </button>
        ))}
      </div>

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
        {(grouped ? groups : [{ key: 'all', title: null, files: files.items }]).map((group) => (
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
                <FileRow key={file.id} file={file} onPreview={setPreviewFile} onDownload={download} onDelete={setFileToDelete} />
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
  return (
    <li className="library-item">
      <span className="library-item__badge" style={{ '--badge-color': `var(--file-${KIND_BADGES[file.kind] ? file.kind : 'other'})` }} aria-hidden="true">
        {KIND_BADGES[file.kind] ?? KIND_BADGES.other}
      </span>
      <span className="library-item__main">
        {file.previewable ? (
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
      {file.previewable && <IconButton className="library-item__preview" icon="file" size={16} label={t('library.preview', { name: file.name })} onClick={() => onPreview(file)} />}
      <IconButton icon="download" size={16} label={t('library.download', { name: file.name })} onClick={() => onDownload(file)} />
      <IconButton icon="trash" size={16} label={t('library.deleteFile', { name: file.name })} onClick={() => onDelete(file)} />
    </li>
  );
}

/* Inline preview: images through their signed URL, text/markdown fetched as text. */
function PreviewModal({ file, onClose, onDownload }) {
  const [state, setState] = useState({ loading: false, text: null, url: null, truncated: false, error: null });
  useEffect(() => {
    if (!file) return undefined;
    let active = true;
    setState({ loading: true, text: null, url: null, truncated: false, error: null });
    const load = file.kind === 'image' ? api.library.getDownloadUrl(file.id).then(({ url }) => ({ url })) : file.kind === 'pdf' ? Promise.resolve({}) : api.library.preview(file.id).then(({ text, truncated }) => ({ text, truncated }));
    load
      .then((res) => active && setState({ loading: false, text: res.text ?? null, url: res.url ?? null, truncated: Boolean(res.truncated), error: null }))
      .catch((error) => active && setState({ loading: false, text: null, url: null, truncated: false, error }));
    return () => {
      active = false;
    };
  }, [file]);

  const isMarkdown = /\.md$/i.test(file?.name ?? '');
  return (
    <Modal
      isOpen={Boolean(file)}
      onClose={onClose}
      title={file?.name ?? ''}
      size="lg"
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            {t('common.close')}
          </Button>
          <Button variant="primary" icon={<Icon name="download" size={16} />} onClick={() => onDownload(file)}>
            {t('library.download', { name: '' }).trim()}
          </Button>
        </>
      }
    >
      <div className="library-preview">
        {state.loading && <Spinner />}
        {state.error && <p className="library-preview__note">{errorMessage(state.error)}</p>}
        {!state.loading && !state.error && file?.kind === 'pdf' && <p className="library-preview__note">{t('library.noPreview')}</p>}
        {state.url && safeUrl(state.url) && <img className="library-preview__img" src={safeUrl(state.url)} alt={file?.name ?? ''} />}
        {state.text !== null && (isMarkdown ? <div className="library-preview__md"><Markdown text={state.text} /></div> : <pre className="library-preview__pre">{state.text}</pre>)}
        {state.truncated && <p className="library-preview__note">{t('library.truncated')}</p>}
      </div>
    </Modal>
  );
}
