import { Component } from 'react';
import { isChunkLoadError, reloadForNewVersion } from '../utils/chunkReload';
import './ErrorBoundary.css';

/*
  Catches render errors so one broken piece never blanks the whole app.

  - A stale chunk after a deploy: reload once, quietly.
  - `fallback={null}`: used around optional widgets (e.g. the search palette),
    which just disappear if they fail.
  - Otherwise: a calm full-page message with a Reload button.
*/
export default class ErrorBoundary extends Component {
  state = { error: null };

  static getDerivedStateFromError(error) {
    return { error };
  }

  componentDidCatch(error, info) {
    if (isChunkLoadError(error)) reloadForNewVersion();
    // Kept in the console for bug reports
    console.error('[B0SS] UI error', error, info?.componentStack);
  }

  reset = () => {
    this.setState({ error: null });
    this.props.onReset?.();
  };

  render() {
    const { error } = this.state;
    const { children, fallback } = this.props;
    if (!error) return children;
    if (fallback !== undefined) return typeof fallback === 'function' ? fallback({ error, reset: this.reset }) : fallback;

    return (
      <div className="error-page" role="alert">
        <h1 className="error-page__title">Something went wrong</h1>
        <p className="error-page__body">This screen hit an error. Reloading usually fixes it; your hunts keep running on the server.</p>
        <div className="error-page__actions">
          <button type="button" className="error-page__button" onClick={() => window.location.reload()}>
            Reload
          </button>
          <button type="button" className="error-page__link" onClick={this.reset}>
            Try again
          </button>
        </div>
      </div>
    );
  }
}
