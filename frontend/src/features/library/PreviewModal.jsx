import { useEffect, useState } from 'react';
import Markdown from '../../components/markdown/Markdown';
import Spinner from '../../components/Spinner';
import Button from '../../components/Button';
import Icon from '../../components/Icon';
import Modal from '../../components/Modal';
import { t } from '../../i18n';
import { api } from '../../services';
import { errorMessage } from '../../utils/errors';
import { safeUrl } from '../../utils/url';
import { isMarkdownName, previewKey, previewName, previewResult } from './previewState';

/*
  Inline preview: images through their signed URL, text/markdown fetched as
  text. Library files load by id by default; the All files view passes its own
  loaders (workspace paths instead of Library ids). Results are keyed to
  their file (previewState) so a previous file's text/image never shows
  under the next title, junk payloads read as no-preview instead of a
  blank modal, and an image that fails to load (expired signed URL)
  falls back to the same note instead of a broken-image icon.
*/
const libraryLoaders = {
  url: (file) => api.library.getDownloadUrl(file.id),
  text: (file) => api.library.preview(file.id),
};

const IDLE = { key: '', loading: false, text: null, url: null, truncated: false, empty: true, error: null, imageFailed: false };

export default function PreviewModal({ file, onClose, onDownload, loaders = libraryLoaders }) {
  const [state, setState] = useState(IDLE);
  const key = previewKey(file);
  useEffect(() => {
    if (!file) {
      setState(IDLE);
      return undefined;
    }
    let active = true;
    setState({ ...IDLE, key, loading: true });
    const load = () => {
      if (file.kind === 'pdf') return Promise.resolve({});
      const loader = file.kind === 'image' ? loaders?.url : loaders?.text;
      if (typeof loader !== 'function') throw new Error(t('library.noPreview'));
      return loader(file);
    };
    // Promise.resolve().then also catches a loader that throws sync.
    Promise.resolve()
      .then(load)
      .then((res) => active && setState({ ...IDLE, key, ...previewResult(file, res) }))
      .catch((error) => active && setState({ ...IDLE, key, error }));
    return () => {
      active = false;
    };
  }, [file, loaders, key]);

  // A result from another file (or a closed modal) never renders: while
  // the new file loads, the modal shows the spinner, not stale content.
  const view = state.key === key && file ? state : { ...IDLE, key, loading: Boolean(file) };
  const fileName = previewName(file);
  const isMarkdown = isMarkdownName(fileName);
  const imageUrl = view.url && !view.imageFailed ? safeUrl(view.url) : null;
  const showNoPreview = !view.loading && !view.error && Boolean(file)
    && (file.kind === 'pdf' || view.empty || (file.kind === 'image' && !imageUrl));
  return (
    <Modal
      isOpen={Boolean(file)}
      onClose={onClose}
      title={fileName}
      size="lg"
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            {t('common.close')}
          </Button>
          <Button variant="primary" icon={<Icon name="download" size={16} />} onClick={() => file && onDownload?.(file)}>
            {t('library.download', { name: '' }).trim()}
          </Button>
        </>
      }
    >
      <div className="library-preview">
        {view.loading && <Spinner />}
        {view.error && <p className="library-preview__note">{errorMessage(view.error)}</p>}
        {showNoPreview && <p className="library-preview__note">{t('library.noPreview')}</p>}
        {imageUrl && (
          <img
            className="library-preview__img"
            src={imageUrl}
            alt={fileName}
            onError={() => setState((s) => (s.key === key ? { ...s, imageFailed: true } : s))}
          />
        )}
        {view.text !== null && view.text !== '' && (isMarkdown ? <div className="library-preview__md"><Markdown text={view.text} /></div> : <pre className="library-preview__pre">{view.text}</pre>)}
        {view.truncated && view.text && <p className="library-preview__note">{t('library.truncated')}</p>}
      </div>
    </Modal>
  );
}
