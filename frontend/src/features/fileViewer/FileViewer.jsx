/*
  FileViewer
  ---------------------------------------------------------------------------
  Opens a file B0SS wrote in its workspace (from a file chip in the chat).

    - FileViewerHost: mounted once by AppLayout on chat screens. Desktop: a
      wide panel slides in on the LEFT of the main area and the chat gets
      narrower (still usable); the right-hand avatar panel closes while it is
      open (via its own setAvatarPanelOpen) and comes back on close if it was
      open. If the user reopens the avatar panel, the viewer steps aside.
      Phones / tablets: full screen with a back button.
    - FileViewer: header (name, type · size, Preview / Raw for Markdown, the
      ⋯ menu: Download, Copy, Copy as Markdown, Open in Library, Close) and
      the body: Markdown formatted, code highlighted, text / logs monospace,
      images inline, PDFs in a frame. Big text files show the first 1 MB.

  Bytes come from GET /workspace/content with the session token (never a
  public link) and are shown from a local blob: URL, revoked on close.
  Esc closes. Reduced motion: no slide.
*/
import { useEffect, useMemo, useRef, useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import Button from '../../components/Button';
import IconButton from '../../components/IconButton';
import Markdown from '../../components/markdown/Markdown';
import Menu from '../../components/Menu';
import Spinner from '../../components/Spinner';
import { ROUTES } from '../../config/app';
import { toast } from '../../context/ToastContext';
import { useMediaQuery } from '../../hooks/useMediaQuery';
import { t } from '../../i18n';
import { api } from '../../services';
import { errorMessage } from '../../utils/errors';
import { formatBytes } from '../../utils/format';
import { highlight } from '../../utils/highlight';
import { goToSafeUrl } from '../../utils/url';
import { setAvatarPanelOpen, useAvatarPanel } from '../avatarPanel/avatarPanelStore';
import { asMarkdown, isTextKind, languageOf, libraryLink, previewPlan, typeLabel, viewerKind } from './fileKinds';
import { VIEWER_DESKTOP_QUERY, closeFileViewer, useFileViewer } from './fileViewerStore';
import { CHANGE_LANGUAGE_DRAFT, changeLanguageDraftFor, isReportFile, reportFileLanguage } from './reportLanguage';
import { dropComposerDraft } from '../chat/composerDraftStore';
import './FileViewer.css';

const CLOSE_ANIMATION_MS = 240;
/** Highlighting stops past this many characters (plain monospace is instant). */
const HIGHLIGHT_MAX_CHARS = 200_000;

export function FileViewerHost() {
  const { file } = useFileViewer();
  const { panelOpen } = useAvatarPanel();
  const isDesktop = useMediaQuery(VIEWER_DESKTOP_QUERY);
  const { pathname } = useLocation();
  const isOpen = Boolean(file);

  // Keep the last file on screen while the panel slides out
  const [shown, setShown] = useState(file);
  useEffect(() => {
    if (file) {
      setShown(file);
      return undefined;
    }
    const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    const timer = setTimeout(() => setShown(null), reduced ? 0 : CLOSE_ANIMATION_MS);
    return () => clearTimeout(timer);
  }, [file]);

  // Desktop: the avatar panel steps aside while the viewer is open, then comes back
  const restorePanel = useRef(false);
  useEffect(() => {
    if (!isDesktop) return;
    if (isOpen && panelOpen) {
      restorePanel.current = true;
      setAvatarPanelOpen(false);
    } else if (!isOpen && restorePanel.current) {
      restorePanel.current = false;
      setAvatarPanelOpen(true);
    }
    // Only on open / close: panelOpen is read here, watched below
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isOpen, isDesktop]);

  // …and if the user opens the avatar panel again meanwhile, the viewer makes room
  const lastPanelOpen = useRef(panelOpen);
  useEffect(() => {
    const wasOpen = lastPanelOpen.current;
    lastPanelOpen.current = panelOpen;
    if (isDesktop && isOpen && panelOpen && !wasOpen) {
      restorePanel.current = false;
      closeFileViewer();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [panelOpen]);

  // Leaving the page with the viewer open must not lose the avatar panel choice
  useEffect(() => {
    const onHide = () => restorePanel.current && setAvatarPanelOpen(true);
    window.addEventListener('pagehide', onHide);
    return () => window.removeEventListener('pagehide', onHide);
  }, []);

  // Another hunt / page: the viewer closes
  const firstPath = useRef(pathname);
  useEffect(() => {
    if (pathname !== firstPath.current) {
      firstPath.current = pathname;
      closeFileViewer();
    }
  }, [pathname]);

  if (!shown) return null;
  return (
    <aside
      className={`file-viewer-host ${isOpen ? 'file-viewer-host--open' : 'file-viewer-host--closing'} ${isDesktop ? 'file-viewer-host--side' : 'file-viewer-host--full'}`}
      aria-label={t('fileViewer.label', { name: shown.name })}
    >
      <FileViewer key={shown.path} file={shown} isFullScreen={!isDesktop} onClose={closeFileViewer} />
    </aside>
  );
}

export default function FileViewer({ file, isFullScreen = false, onClose }) {
  const navigate = useNavigate();
  const rootRef = useRef(null);
  const kind = viewerKind(file.name, file.mimeType);
  const plan = useMemo(() => previewPlan(file), [file]);
  const [mode, setMode] = useState('preview'); // Markdown only: 'preview' | 'raw'
  const [view, setView] = useState({ status: plan.load === 'none' ? 'none' : 'loading', text: '', url: null, truncated: false, error: null });
  const [attempt, setAttempt] = useState(0);
  // Cycle 21 report language: status (active/available/stale) for the
  // header option; the file's own suffix decides rendering direction.
  const isReport = kind === 'markdown' && isReportFile(file.path);
  const fileLang = reportFileLanguage(file.path);
  const [langStatus, setLangStatus] = useState(null);
  useEffect(() => {
    if (!isReport) return undefined;
    let live = true;
    api.library.reportLanguage(file.path)
      .then((status) => { if (live) setLangStatus(status); })
      .catch(() => { /* option still works without status */ });
    return () => { live = false; };
  }, [file.path, isReport]);

  // Bhavesh's flow: clicking drops "Change the language into " into the
  // chat input (focused, caret at the end) — the user finishes the
  // sentence and sends it; sending converts + sets the report language.
  // Picking from the optional list only completes the draft sentence.
  const dropLanguageDraft = (draftText) => {
    if (isFullScreen) onClose();
    dropComposerDraft(draftText);
  };

  // Load the bytes (text or a local blob: URL)
  useEffect(() => {
    if (plan.load === 'none') return undefined;
    const controller = new AbortController();
    let objectUrl = null;
    setView((current) => ({ ...current, status: 'loading', error: null }));
    api.library
      .getWorkspaceContent(file.path, { limit: plan.load === 'head' ? plan.limit : undefined, signal: controller.signal })
      .then(async (blob) => {
        if (controller.signal.aborted) return;
        if (isTextKind(kind)) {
          const text = await blob.text();
          setView({ status: 'ready', text, url: null, truncated: plan.load === 'head', error: null });
        } else {
          const type = kind === 'pdf' ? 'application/pdf' : file.mimeType || blob.type;
          objectUrl = URL.createObjectURL(new Blob([blob], { type }));
          setView({ status: 'ready', text: '', url: objectUrl, truncated: false, error: null });
        }
      })
      .catch((error) => {
        if (!controller.signal.aborted) setView({ status: 'error', text: '', url: null, truncated: false, error });
      });
    return () => {
      controller.abort();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [file, kind, plan, attempt]);

  // Focus the viewer when it opens; Esc closes it (unless a menu inside is open)
  useEffect(() => {
    rootRef.current?.focus({ preventScroll: true });
    const onKey = (event) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      if (event.target?.closest?.('[role="menu"]')) return;
      if (document.querySelector('.message-menu, dialog[open]')) return; // something else owns Esc right now
      onClose();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [onClose]);

  const download = () =>
    api.library
      .getWorkspaceDownloadUrl(file.path)
      .then(({ url }) => goToSafeUrl(url))
      .catch((error) => toast.error(errorMessage(error)));

  const copy = async (asMd) => {
    try {
      if (isTextKind(kind)) await navigator.clipboard.writeText(asMd ? asMarkdown(view.text, file.name) : view.text);
      else if (kind === 'image' && view.url && window.ClipboardItem) {
        const blob = await (await fetch(view.url)).blob();
        await navigator.clipboard.write([new window.ClipboardItem({ [blob.type || 'image/png']: blob })]);
      } else throw new Error('unsupported');
      toast.show(t('fileViewer.copied'));
    } catch {
      toast.error(t('fileViewer.copyFailed'));
    }
  };

  const openInLibrary = () => {
    onClose();
    navigate(libraryLink(file.path, ROUTES.library));
  };

  const canCopy = view.status === 'ready' && (isTextKind(kind) || (kind === 'image' && typeof window !== 'undefined' && 'ClipboardItem' in window));
  const menuItems = [
    { label: t('fileViewer.download'), icon: 'download', onSelect: download },
    ...(canCopy ? [{ label: t('fileViewer.copy'), icon: 'copy', onSelect: () => copy(false) }] : []),
    ...(canCopy && isTextKind(kind) ? [{ label: t('fileViewer.copyMarkdown'), icon: 'copyMarkdown', onSelect: () => copy(true) }] : []),
    { label: t('fileViewer.openInLibrary'), icon: 'library', onSelect: openInLibrary },
  ];

  const meta = [typeLabel(file.name, file.mimeType), Number.isFinite(file.size) ? formatBytes(file.size) : null].filter(Boolean).join(' · ');

  return (
    <div ref={rootRef} className={`file-viewer ${isFullScreen ? 'file-viewer--full' : ''}`} role="dialog" aria-modal={isFullScreen ? 'true' : undefined} aria-label={file.name} tabIndex={-1}>
      <header className="file-viewer__header">
        {isFullScreen && <IconButton className="file-viewer__back" icon="chevronLeft" label={t('fileViewer.back')} onClick={onClose} />}
        <div className="file-viewer__title">
          <h2 className="file-viewer__name" title={file.path}>
            {file.name}
          </h2>
          <span className="file-viewer__meta">{meta}</span>
        </div>
        {isReport && (
          <div className="file-viewer__lang">
            <button
              type="button"
              className="file-viewer__lang-button"
              onClick={() => dropLanguageDraft(CHANGE_LANGUAGE_DRAFT)}
              title={langStatus ? t('fileViewer.reportLanguage', { name: langStatus.activeName }) : undefined}
            >
              {t('fileViewer.changeLanguage')}
              {langStatus?.activeName ? <span className="file-viewer__lang-active">{langStatus.activeName}</span> : null}
            </button>
            {langStatus?.availableLanguages?.length > 0 && (
              <select
                className="file-viewer__lang-picker"
                aria-label={t('fileViewer.changeLanguage')}
                value=""
                onChange={(event) => {
                  const picked = langStatus.availableLanguages.find((l) => l.code === event.target.value);
                  if (picked) dropLanguageDraft(changeLanguageDraftFor(picked.name));
                }}
              >
                <option value="">{t('fileViewer.pickLanguage')}</option>
                {langStatus.availableLanguages.map((l) => (
                  <option key={l.code} value={l.code}>{l.name}</option>
                ))}
              </select>
            )}
          </div>
        )}
        {kind === 'markdown' && view.status === 'ready' && (
          <div className="segmented file-viewer__mode" role="radiogroup" aria-label={t('fileViewer.mode')}>
            {['preview', 'raw'].map((m) => (
              <button key={m} type="button" role="radio" aria-checked={mode === m} className="segmented__item" onClick={() => setMode(m)}>
                {t(`fileViewer.${m}`)}
              </button>
            ))}
          </div>
        )}
        <Menu label={t('fileViewer.more')} items={menuItems} />
        {!isFullScreen && <IconButton icon="close" label={t('fileViewer.close')} onClick={onClose} />}
      </header>

      <div className="file-viewer__body">
        {view.status === 'loading' && (
          <div className="file-viewer__state">
            <Spinner size={18} />
            <span>{t('fileViewer.loading')}</span>
          </div>
        )}
        {view.status === 'error' && (
          <div className="file-viewer__state" role="alert">
            <span>{errorMessage(view.error) || t('fileViewer.loadFailed')}</span>
            <div className="file-viewer__state-actions">
              <Button size="sm" variant="secondary" onClick={() => setAttempt((n) => n + 1)}>
                {t('common.retry')}
              </Button>
              <Button size="sm" variant="ghost" onClick={download}>
                {t('fileViewer.download')}
              </Button>
            </div>
          </div>
        )}
        {view.status === 'none' && (
          <div className="file-viewer__state">
            <span>{plan.reason === 'too_large' ? t('fileViewer.tooLarge') : t('fileViewer.noPreview')}</span>
            <Button size="sm" variant="secondary" onClick={download}>
              {t('fileViewer.download')}
            </Button>
          </div>
        )}
        {view.status === 'ready' && (
          <>
            {isReport && langStatus?.stale && fileLang.code !== 'en' && (
              <p className="file-viewer__note" role="status">{t('fileViewer.reportStale')}</p>
            )}
            {view.truncated && (
              <p className="file-viewer__note">
                {t('fileViewer.truncated', { size: formatBytes(plan.limit ?? view.text.length) })}{' '}
                <button type="button" className="file-viewer__link" onClick={download}>
                  {t('fileViewer.download')}
                </button>
              </p>
            )}
            <FileContent kind={kind} file={file} view={view} mode={mode} lang={isReport ? fileLang : null} />
          </>
        )}
      </div>
    </div>
  );
}

function FileContent({ kind, file, view, mode, lang = null }) {
  if (kind === 'image') return <div className="file-viewer__image"><img src={view.url} alt={file.name} /></div>;
  if (kind === 'video') {
    return (
      <div className="file-viewer__image">
        {/* Elite report media: reproduction recording from the Library. */}
        <video src={view.url} controls playsInline preload="metadata" aria-label={file.name} style={{ maxWidth: '100%', maxHeight: '100%' }} />
      </div>
    );
  }
  if (kind === 'pdf') return <iframe className="file-viewer__pdf" src={view.url} title={file.name} />;
  if (kind === 'markdown' && mode === 'preview') {
    return (
      <div className="file-viewer__markdown" dir={lang?.dir} lang={lang?.code === 'hinglish' ? 'hi-Latn' : lang?.code}>
        <Markdown text={view.text} />
      </div>
    );
  }
  if (kind === 'code') return <CodeView text={view.text} lang={languageOf(file.name)?.lang} />;
  return <pre className="file-viewer__text">{view.text}</pre>;
}

function CodeView({ text, lang }) {
  const tokens = useMemo(() => (text.length > HIGHLIGHT_MAX_CHARS ? [{ type: 'plain', text }] : highlight(text, lang)), [text, lang]);
  return (
    <pre className="file-viewer__text file-viewer__code">
      <code>
        {tokens.map((token, index) =>
          token.type === 'plain' ? token.text : (
            <span key={index} className={`tok-${token.type}`}>
              {token.text}
            </span>
          ),
        )}
      </code>
    </pre>
  );
}
