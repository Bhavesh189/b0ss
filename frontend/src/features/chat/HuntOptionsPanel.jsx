import { useCallback, useEffect, useState } from 'react';
import { api } from '../../services';
import { groupActions, simpleActionBody, findingActions, recoverySummary, runnableActions } from './huntOptions';
import './HuntOptionsPanel.css';

// Cycle 25 (held frontend): proactive hunt options + recovery.
// Renders ONLY the server-derived availableActions (with the reason an
// option is unavailable), plus quarantine recovery with preview,
// validated restore, and confirm-token discard. No model text, no
// invented actions, no chat nagging — options live here, not in chat.
export default function HuntOptionsPanel({ chatId }) {
  const [status, setStatus] = useState(null);
  const [recovery, setRecovery] = useState(null);
  const [busy, setBusy] = useState(null);
  const [note, setNote] = useState(null);
  const [open, setOpen] = useState(false);

  const refresh = useCallback(async () => {
    const [sup, rec] = await Promise.all([
      api.chats.supervisor(chatId).catch(() => null),
      api.chats.recovery(chatId).catch(() => null),
    ]);
    setStatus(sup);
    setRecovery(rec);
  }, [chatId]);

  useEffect(() => { refresh(); }, [refresh]);

  const run = async (key, fn) => {
    setBusy(key);
    setNote(null);
    try {
      const result = await fn();
      setNote(result?.ok === false
        ? `Not done: ${result.reason ?? 'nothing to do'}`
        : 'Done. Hunt state refreshed.');
    } catch (err) {
      setNote(err?.message ?? 'That option could not run.');
    } finally {
      setBusy(null);
      refresh();
    }
  };

  if (!status) return null;
  const { available, unavailable } = groupActions(status.availableActions ?? []);
  const runnable = runnableActions(status.availableActions ?? []);
  const rec = recoverySummary(recovery ?? status.recovery);
  if (!runnable.length && !rec.quarantined && !status.runningUnknown) return null;

  return (
    <div className="hunt-options">
      <button type="button" className="hunt-options__strip" onClick={() => setOpen(!open)} aria-expanded={open}>
        <span>
          Hunt options · {runnable.length} available
          {status.runningUnknown ? ' · hunt state unknown right now' : ''}
          {rec.quarantined ? ` · ${rec.quarantined} quarantined file(s) need recovery` : ''}
        </span>
        <span aria-hidden="true">{open ? '▾' : '▸'}</span>
      </button>
      {open && (
        <div className="hunt-options__body">
          {note && <p className="hunt-options__note" role="status">{note}</p>}
          <div className="hunt-options__row">
            {runnable.map((action) => {
              const body = simpleActionBody(action);
              const perFinding = findingActions(action);
              if (perFinding.length) {
                return perFinding.map(({ findingId, body: findingBody }) => (
                  <button
                    key={`${action.id}:${findingId}`}
                    type="button"
                    disabled={busy != null}
                    onClick={() => run(`${action.id}:${findingId}`,
                      () => api.chats.huntAction(chatId, action.path, findingBody))}
                  >
                    {action.label} · {findingId}
                  </button>
                ));
              }
              if (body == null) return null;
              return (
                <button
                  key={action.id}
                  type="button"
                  disabled={busy != null}
                  onClick={() => {
                    if (action.destructive && !window.confirm(`${action.label}?`)) return;
                    run(action.id, () => api.chats.huntAction(chatId, action.path, body));
                  }}
                >
                  {action.label}
                </button>
              );
            })}
          </div>
          {unavailable.length > 0 && (
            <details className="hunt-options__unavailable-wrap">
              <summary>Why some options are unavailable</summary>
              <ul className="hunt-options__unavailable">
                {unavailable.map((action) => (
                  <li key={action.id}>
                    <span>{action.label}</span>
                    <span className="hunt-options__reason">{action.reason}</span>
                  </li>
                ))}
              </ul>
            </details>
          )}
          {rec.quarantined > 0 && (
            <div className="hunt-options__recovery">
              <h2>Recover quarantined hunt data</h2>
              <p>
                Corrupt files were preserved, never overwritten. Restore is
                validation-gated; discard keeps the bytes for forensics and
                starts that file fresh.
              </p>
              {(recovery?.items ?? []).map((item) => (
                <div key={item.id} className="hunt-options__recovery-item">
                  <span>
                    {item.kind} · quarantined {item.quarantinedAt ?? ''}
                    {item.preview?.counts
                      ? ` · ${Object.entries(item.preview.counts).map(([k, v]) => `${k} ${v}`).join(', ')}`
                      : ''}
                    {!item.restorable && item.restoreBlockedReason
                      ? ` · cannot restore: ${item.restoreBlockedReason}` : ''}
                  </span>
                  <span className="hunt-options__row">
                    <button
                      type="button"
                      disabled={busy != null || !item.restorable}
                      onClick={() => run(`restore:${item.id}`,
                        () => api.chats.recoveryAction(chatId, item.id, 'restore', {}))}
                    >
                      Restore
                    </button>
                    <button
                      type="button"
                      disabled={busy != null}
                      onClick={() => {
                        if (!window.confirm(`Discard the ${item.kind} quarantine and start that file fresh? The preserved bytes stay on disk.`)) return;
                        run(`discard:${item.id}`, async () => {
                          const { confirmToken } = await api.chats.confirmToken(chatId, {
                            action: 'recovery-discard', targetId: item.id,
                          });
                          return api.chats.recoveryAction(chatId, item.id, 'discard', { confirmToken });
                        });
                      }}
                    >
                      Discard…
                    </button>
                  </span>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
