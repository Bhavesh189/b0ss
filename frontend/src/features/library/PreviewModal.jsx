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

/*
  Inline preview: images through their signed URL, text/markdown fetched as
  text. Library files load by id by default; the All files view passes its own
  loaders (workspace paths instead of Library ids).
*/
const libraryLoaders = {
  url: (file) => api.library.getDownloadUrl(file.id),
  text: (file) => api.library.preview(file.id),
};

export default function PreviewModal({ file, onClose, onDownload, loaders = libraryLoaders }) {
  const [state, setState] = useState({ loading: false, text: null, url: null, truncated: false, error: null });
  useEffect(() => {
    if (!file) return undefined;
    let active = true;
    setState({ loading: true, text: null, url: null, truncated: false, error: null });
    const load = file.kind === 'image' ? loaders.url(file).then(({ url }) => ({ url })) : file.kind === 'pdf' ? Promise.resolve({}) : loaders.text(file).then(({ text, truncated }) => ({ text, truncated }));
    load
      .then((res) => active && setState({ loading: false, text: typeof res.text === 'string' ? res.text : null, url: typeof res.url === 'string' ? res.url : null, truncated: res.truncated === true, error: null }))
      .catch((error) => active && setState({ loading: false, text: null, url: null, truncated: false, error }));
    return () => {
      active = false;
    };
  }, [file, loaders]);

  const fileName = typeof file?.name === 'string' ? file.name : '';
  const isMarkdown = /\.md$/i.test(fileName);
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
        {state.url && safeUrl(state.url) && <img className="library-preview__img" src={safeUrl(state.url)} alt={fileName} />}
        {state.text !== null && (isMarkdown ? <div className="library-preview__md"><Markdown text={state.text} /></div> : <pre className="library-preview__pre">{state.text}</pre>)}
        {state.truncated && <p className="library-preview__note">{t('library.truncated')}</p>}
      </div>
    </Modal>
  );
}
