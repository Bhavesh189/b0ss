import { useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import Button from '../../components/Button';
import Spinner from '../../components/Spinner';
import { ROUTES } from '../../config/app';
import { useChats } from '../../context/ChatsContext';
import { useToast } from '../../context/ToastContext';
import { useAsync } from '../../hooks/useAsync';
import { t } from '../../i18n';
import { api } from '../../services';
import { errorMessage } from '../../utils/errors';
import { pollWhenVisible } from '../../utils/polling';
import {
  controlAvailability, spendRoleRows, verdictRows, formatTokens,
  browseRows, frontierRows, authzRows, logicRows, findingsRows,
  governorRows, contextCostRows, optionsRows, planHead, queueRows,
  activeRows, workerSummary, ladderRows, budgetRows, completionRows,
  reportLanguageName,
} from './planPanel';

/*
  War Room plan panel (Cycle 12): the supervisor's live state for one
  hunt — planner queue, workers, manager verdicts, stall ladder,
  budget pacing, completion checklist and spend by role — plus the
  hunt controls (pause / resume / stop) and per-hunt caps (budget,
  worker count within the hard cap). Everything shown is code-derived
  from the recorded plan; the panel refreshes while the hunt runs.
*/
export default function PlanPanel({ nodes = [] }) {
  const chats = useChats();
  const toast = useToast();
  const huntIds = useMemo(() => {
    const nodeList = Array.isArray(nodes) ? nodes : [];
    const chatList = Array.isArray(chats.items) ? chats.items : [];
    const touched = [...new Set(nodeList.map((n) => n?.chatId).filter((id) => typeof id === 'string' && id))];
    const rest = chatList.map((c) => c?.id)
      .filter((id) => typeof id === 'string' && id && !touched.includes(id));
    return [...touched, ...rest];
  }, [nodes, chats.items]);
  const [chatId, setChatId] = useState(null);
  const active = chatId ?? huntIds[0] ?? null;
  const plan = useAsync(() => (active ? api.warroom.plan(active) : Promise.resolve(null)), [active]);
  const status = plan.data;
  const [busy, setBusy] = useState(null);
  const [budgetCap, setBudgetCap] = useState('');
  const [workerCap, setWorkerCap] = useState('');

  useEffect(() => {
    if (!status?.running) return undefined;
    return pollWhenVisible(() => plan.reload(), 8000);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [status?.running, active]);

  // Report language + avatar state: fetched once per hunt/report,
  // never on the status poll (the language endpoint registers the
  // report artefact; polling it would mutate on a read).
  const [langStatus, setLangStatus] = useState(null);
  const [avatarState, setAvatarState] = useState(undefined); // undefined=loading, null=unknown
  const reportPath = typeof status?.depth?.reportPath === 'string'
    ? status.depth.reportPath : null;
  useEffect(() => {
    let live = true;
    setLangStatus(null);
    if (reportPath) {
      api.library.reportLanguage(reportPath)
        .then((s) => { if (live) setLangStatus(s); })
        .catch(() => { if (live) setLangStatus(null); });
    }
    return () => { live = false; };
  }, [reportPath]);
  useEffect(() => {
    let live = true;
    Promise.resolve().then(() => api.avatar.get())
      .then((s) => { if (live) setAvatarState(s); })
      .catch(() => { if (live) setAvatarState(null); });
    return () => { live = false; };
  }, []);

  useEffect(() => {
    const capText = (v) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? String(v) : '');
    setBudgetCap(capText(status?.options?.budgetCapTokens));
    setWorkerCap(capText(status?.options?.workerCap));
  }, [status?.options?.budgetCapTokens, status?.options?.workerCap]);

  if (!huntIds.length) return <p className="warroom-muted">{t('warRoom.noHunts')}</p>;
  const titleOf = (id) => {
    const title = (Array.isArray(chats.items) ? chats.items : [])
      .find((c) => c?.id === id)?.title;
    return typeof title === 'string' && title ? title : t('library.unknownHunt');
  };
  const controls = controlAvailability(status);
  const head = planHead(status);
  const queue = queueRows(status);
  const activeIntents = activeRows(status);
  const workers = workerSummary(status);
  const ladder = ladderRows(status);
  const budget = budgetRows(status);
  const completion = completionRows(status);

  const act = async (name, fn) => {
    setBusy(name);
    try {
      const result = await fn(active);
      if (result?.status) plan.setData(result.status);
      else plan.reload();
    } catch (error) {
      toast.error(errorMessage(error));
    } finally {
      setBusy(null);
    }
  };

  const saveOptions = () => act('options', (id) => api.chats.huntOptions(id, {
    budgetCapTokens: budgetCap ? Number(budgetCap) : null,
    workerCap: workerCap ? Number(workerCap) : null,
  }));

  return (
    <div className="warroom-plan">
      <label className="warroom-timeline__pick">
        <span>{t('warRoom.pickHunt')}</span>
        <select value={active ?? ''} onChange={(e) => setChatId(e.target.value)}>
          {huntIds.map((id) => (
            <option key={id} value={id}>{titleOf(id)}</option>
          ))}
        </select>
      </label>

      {plan.isLoading && !status ? (
        <Spinner />
      ) : plan.error ? (
        <p className="warroom-muted">{errorMessage(plan.error)}</p>
      ) : !status || (!status.plan?.intents && !status.running && !status.outcome
        && !status.depth?.frontier?.total && !status.browseFirst?.required) ? (
        <p className="warroom-muted">{t('warRoom.plan.empty')}</p>
      ) : (
        <>
          <div className="warroom-plan__head card">
            <div>
              <strong>{head.label}</strong>
              <p className="warroom-muted">
                {t('warRoom.plan.epoch', { epoch: head.epoch, tick: head.tick })}
                {' · '}{head.running ? t('warRoom.plan.running') : t('warRoom.plan.idle')}
                {head.outcome ? ` · ${t('warRoom.plan.outcome', { outcome: head.outcome })}` : ''}
                {head.controlState ? ` · ${head.controlState}` : ''}
              </p>
            </div>
            <div className="warroom-plan__controls">
              <Button size="sm" variant="secondary" disabled={!controls.pause} isLoading={busy === 'pause'} onClick={() => act('pause', api.chats.pause)}>
                {t('warRoom.plan.pause')}
              </Button>
              <Button size="sm" variant="secondary" disabled={!controls.resume} isLoading={busy === 'resume'} onClick={() => act('resume', api.chats.resume)}>
                {t('warRoom.plan.resume')}
              </Button>
              <Button size="sm" variant="ghost" disabled={!controls.stop} isLoading={busy === 'stop'} onClick={() => act('stop', api.chats.stop)}>
                {t('warRoom.plan.stop')}
              </Button>
              <Button size="sm" variant="ghost" onClick={() => plan.reload()}>
                {t('warRoom.plan.refresh')}
              </Button>
            </div>
            <div className="warroom-plan__options">
              <label>
                <span>{t('warRoom.plan.budgetCap')}</span>
                <input type="number" min="1500" max="10000000" step="1000" value={budgetCap} onChange={(e) => setBudgetCap(e.target.value)} placeholder="—" />
              </label>
              <label>
                <span>{t('warRoom.plan.workerCap')}</span>
                <input type="number" min="1" max="3" step="1" value={workerCap} onChange={(e) => setWorkerCap(e.target.value)} placeholder="3" />
              </label>
              <Button size="sm" variant="secondary" isLoading={busy === 'options'} onClick={saveOptions}>
                {t('warRoom.plan.saveOptions')}
              </Button>
            </div>
          </div>

          <div className="warroom-plan__grid">
            <section className="card warroom-plan__card">
              <h2>{t('warRoom.plan.queue')} · {t('warRoom.plan.queuedCount', { count: head.queueCount })}</h2>
              {queue.length ? (
                <ul className="warroom-plan__list">
                  {queue.map((intent) => (
                    <li key={intent.key}>
                      <span className="warroom-plan__kind">{intent.kind}</span>
                      <span>{intent.title}</span>
                      <span className="warroom-muted">{intent.status} · {intent.attempts}/{intent.maxAttempts}</span>
                    </li>
                  ))}
                </ul>
              ) : <p className="warroom-muted">{t('warRoom.plan.noQueue')}</p>}
              {activeIntents.length > 0 && (
                <>
                  <h3>{t('warRoom.plan.active')}</h3>
                  <ul className="warroom-plan__list">
                    {activeIntents.map((intent) => (
                      <li key={intent.key}>
                        <span className="warroom-plan__kind">{intent.kind}</span>
                        <span>{intent.title}</span>
                        <span className="warroom-muted">{intent.status}</span>
                      </li>
                    ))}
                  </ul>
                </>
              )}
            </section>

            <section className="card warroom-plan__card">
              <h2>{t('warRoom.plan.workers')}</h2>
              <p className="warroom-muted">
                {t('warRoom.plan.workersActive', { count: workers.active, retired: workers.retired })}
              </p>
              {workers.workers.length ? (
                <ul className="warroom-plan__list">
                  {workers.workers.map((worker) => (
                    <li key={worker.key}>
                      <span className="warroom-plan__kind">{worker.family}</span>
                      <span>{worker.lane} · gen {worker.generation} · {worker.status}</span>
                      <span className="warroom-muted">{formatTokens(worker.tokensUsed)}/{formatTokens(worker.tokenSlice)}</span>
                    </li>
                  ))}
                </ul>
              ) : <p className="warroom-muted">{t('warRoom.plan.noWorkers')}</p>}
              <h3>{t('warRoom.plan.verdicts')}</h3>
              {verdictRows(status).length ? (
                <ul className="warroom-plan__list">
                  {verdictRows(status).map(({ verdict, count }) => (
                    <li key={verdict}><span>{verdict}</span><span className="warroom-muted">{count}</span></li>
                  ))}
                </ul>
              ) : <p className="warroom-muted">{t('warRoom.plan.noVerdicts')}</p>}
            </section>

            <section className="card warroom-plan__card">
              <h2>{t('warRoom.plan.stallLadder')}</h2>
              <ol className="warroom-plan__ladder">
                {ladder.rungs.map((rung) => (
                  <li key={rung.key} className={rung.current ? 'is-current' : ''}>{rung.action}</li>
                ))}
              </ol>
              {ladder.recent.map((stall) => (
                <p key={stall.key} className="warroom-muted">
                  {stall.kind} → {stall.recovery || '—'}
                </p>
              ))}
            </section>

            <section className="card warroom-plan__card">
              <h2>{t('warRoom.plan.budget')}</h2>
              <ul className="warroom-plan__list">
                {budget.reservations.map((r) => (
                  <li key={r.role}>
                    <span>{r.role} ({r.sharePct}%)</span>
                    <span className="warroom-muted">
                      {r.remainingTokens == null ? t('warRoom.plan.unlimited') : `${formatTokens(r.remainingTokens)} left`}
                      {' · '}{formatTokens(r.spentTokens)} spent
                    </span>
                  </li>
                ))}
              </ul>
              {budget.cap && (
                <p className="warroom-muted">
                  {t('warRoom.plan.capRemaining', {
                    remaining: formatTokens(budget.cap.remainingTokens),
                    cap: formatTokens(budget.cap.budgetCapTokens),
                  })}
                </p>
              )}
              {budget.low && <p className="warroom-muted">{t('warRoom.plan.low')}</p>}
              <h3>{t('warRoom.plan.spendByRole')}</h3>
              <ul className="warroom-plan__list">
                {spendRoleRows(status).map((row) => (
                  <li key={row.role}>
                    <span>{row.role}</span>
                    <span className="warroom-muted">{formatTokens(row.tokens)} · {row.sharePct}% · {row.calls} calls</span>
                  </li>
                ))}
              </ul>
            </section>

            <section className="card warroom-plan__card">
              <h2>{t('warRoom.plan.completion')}</h2>
              <ul className="warroom-plan__checklist">
                {completion.map((item) => (
                  <li key={item.key} className={item.ok === true ? 'is-ok' : item.ok === false ? 'is-blocked' : ''}>
                    <span aria-hidden="true">{item.ok === true ? '✓' : item.ok === false ? '✕' : '?'}</span>
                    <span>{item.label}{item.count ? ` (${item.count})` : ''}</span>
                  </li>
                ))}
              </ul>
            </section>

            {/* Cycle 26 hunt-depth surfacing: browse-first, frontier,
                authz, business logic, findings classes + media,
                governor/context-cost, options/recovery, report
                language + avatar. All values code-derived from the
                status API; target/hunt strings render as React text
                (escaped), lists capped, empty = honest not-recorded. */}
            <DepthCards status={status} langStatus={langStatus} avatarState={avatarState} reportPath={reportPath} />
          </div>

          {active && (
            <Link className="warroom-detail__link" to={ROUTES.chat(active)}>
              {t('warRoom.openHunt')}
            </Link>
          )}
        </>
      )}
    </div>
  );
}

function DepthCards({ status, langStatus, avatarState, reportPath }) {
  const browse = browseRows(status);
  const frontier = frontierRows(status);
  const authz = authzRows(status);
  const logic = logicRows(status);
  const findings = findingsRows(status);
  const governor = governorRows(status);
  const contextCost = contextCostRows(status);
  const options = optionsRows(status);
  const d = (key, vars) => t(`warRoom.plan.depth.${key}`, vars);
  return (
    <>
      <section className="card warroom-plan__card">
        <h2>{d('browse')}</h2>
        {!browse ? <p className="warroom-muted">{d('browseEmpty')}</p>
          : browse.legacy ? <p className="warroom-muted">{d('browseLegacy')}</p> : (
            <>
              <p className="warroom-muted">
                {browse.status} · {d('hostsAccounted', { accounted: browse.accountedHosts, total: browse.totalHosts })}
                {browse.pct != null ? ` (${browse.pct}%)` : ''}
              </p>
              <p className="warroom-muted">{d('pagesFlows', {
                pages: browse.toolPages, flows: browse.toolFlows,
                blocked: browse.blockedCount, waived: browse.waivedHosts,
              })}</p>
              <ul className="warroom-plan__list">
                {browse.hosts.map((h) => (
                  <li key={h.asset}>
                    <span className="warroom-plan__kind">{h.status}</span>
                    <span className="warroom-plan__wrap">{h.asset}</span>
                    <span className="warroom-muted">{h.toolPages} pages{h.flowKinds.length ? ` · ${h.flowKinds.join(', ')}` : ''}</span>
                  </li>
                ))}
              </ul>
              {browse.hostsTruncated > 0 && <p className="warroom-muted">{d('more', { count: browse.hostsTruncated })}</p>}
            </>
          )}
      </section>

      <section className="card warroom-plan__card">
        <h2>{d('frontier')}</h2>
        {!frontier || !frontier.total ? <p className="warroom-muted">{d('frontierEmpty')}</p> : (
          <>
            {frontier.frozen && <p className="warroom-muted">{d('frontierPhase', { phase: frontier.phase })}</p>}
            <p className="warroom-muted">{d('frontierLine', {
              accounted: frontier.accounted, total: frontier.total, pct: frontier.pct ?? 0,
              tested: frontier.tested, closed: frontier.closedWithReason, unresolved: frontier.unresolved,
            })}</p>
            {frontier.next.length > 0 && (
              <>
                <h3>{d('nextCells')}</h3>
                <ul className="warroom-plan__list">
                  {frontier.next.map((c, i) => (
                    <li key={`${c.assetKey}:${c.riskFamily}:${c.actor}:${i}`}>
                      <span className="warroom-plan__kind">{c.riskFamily}</span>
                      <span className="warroom-plan__wrap">{c.assetKey}</span>
                      <span className="warroom-muted">{c.actor} · {c.status}</span>
                    </li>
                  ))}
                </ul>
              </>
            )}
          </>
        )}
      </section>

      <section className="card warroom-plan__card">
        <h2>{d('authz')}</h2>
        {!authz || !authz.resources ? <p className="warroom-muted">{d('authzEmpty')}</p> : (
          <>
            <p className="warroom-muted">{d('authzLine', authz)}</p>
            {(authz.leak > 0 || authz.suspected > 0) && (
              <p className="warroom-muted">{d('authzUnverified', authz)}</p>
            )}
            <ul className="warroom-plan__list">
              {authz.next.map((n, i) => (
                <li key={`${n.host}${n.pathTemplate}:${n.actor}:${i}`}>
                  <span className="warroom-plan__kind">{n.method}</span>
                  <span className="warroom-plan__wrap">{n.host}{n.pathTemplate}</span>
                  <span className="warroom-muted">{n.actor} · {n.state}{n.stale ? ' · stale' : ''}</span>
                </li>
              ))}
            </ul>
          </>
        )}
        <h3>{d('logic')}</h3>
        {!logic ? <p className="warroom-muted">{d('logicEmpty')}</p> : (
          <>
            <p className="warroom-muted">{d('logicLine', logic)}</p>
            {logic.paymentGateTripped > 0 && (
              <p className="warroom-muted">{d('paymentGate', { count: logic.paymentGateTripped })}</p>
            )}
            <ul className="warroom-plan__list">
              {logic.next.map((n, i) => (
                <li key={`${n.workflowKind}:${n.kind}:${i}`}>
                  <span className="warroom-plan__kind">{n.workflowKind}</span>
                  <span>{n.kind}</span>
                  <span className="warroom-muted warroom-plan__wrap">{n.host}{n.needsDeclaration ? ' · needs declaration' : ''}</span>
                </li>
              ))}
            </ul>
          </>
        )}
      </section>

      <section className="card warroom-plan__card">
        <h2>{d('findings')}</h2>
        {!findings ? <p className="warroom-muted">{d('findingsEmpty')}</p> : (
          <ul className="warroom-plan__list">
            <li><span>{d('evidenceVerified')}</span><span className="warroom-muted">{findings.evidenceVerified}</span></li>
            <li><span>{d('evidenceCandidate')}</span><span className="warroom-muted">{findings.evidenceCandidate}</span></li>
            <li><span>{d('legacyVerified')}</span><span className="warroom-muted">{findings.legacyVerified}</span></li>
            <li><span>{d('suspected')}</span><span className="warroom-muted">{findings.suspected}</span></li>
          </ul>
        )}
        <p className="warroom-muted">
          {findings?.media?.recordings
            ? d('media', findings.media)
            : d('mediaEmpty')}
        </p>
      </section>

      <section className="card warroom-plan__card">
        <h2>{d('governor')}</h2>
        {!governor ? <p className="warroom-muted">{d('governorEmpty')}</p> : (
          <>
            <p className="warroom-muted">{d('governorLine', {
              ...governor.totals, denied: governor.totals.deniedRate,
              r429: governor.totals.responses429, r503: governor.totals.responses503,
            })}</p>
            <ul className="warroom-plan__list">
              {governor.hosts.map((h) => (
                <li key={h.host}>
                  <span className="warroom-plan__wrap">{h.host}</span>
                  <span className="warroom-muted">
                    {h.tokens}/{h.capacity}{h.braked ? ` · ${d('braked')}` : ''}
                    {h.deferrals ? ` · ${h.deferrals} deferrals` : ''}
                  </span>
                </li>
              ))}
            </ul>
            {governor.hostsTruncated > 0 && <p className="warroom-muted">{d('more', { count: governor.hostsTruncated })}</p>}
          </>
        )}
        <h3>{d('contextCost')}</h3>
        {!contextCost ? <p className="warroom-muted">{d('contextEmpty')}</p> : (
          <>
            <p className="warroom-muted">{d('contextLine', {
              est: formatTokens(contextCost.estTokens),
              actual: contextCost.providerPromptTokens != null
                ? d('contextActual', {
                  prompt: formatTokens(contextCost.providerPromptTokens),
                  completion: formatTokens(contextCost.providerCompletionTokens ?? 0),
                }) : '',
            })}</p>
            <ul className="warroom-plan__list">
              {contextCost.sections.map((s) => (
                <li key={s.name}><span>{s.name}</span><span className="warroom-muted">~{formatTokens(s.estTokens)}</span></li>
              ))}
            </ul>
          </>
        )}
      </section>

      <section className="card warroom-plan__card">
        <h2>{d('options')}</h2>
        <p className="warroom-muted">{d('optionsLine', {
          available: options.availableCount, unavailable: options.unavailableCount,
        })}</p>
        {options.labels.length > 0 && (
          <ul className="warroom-plan__list">
            {options.labels.map((label) => <li key={label}><span>{label}</span></li>)}
          </ul>
        )}
        {options.quarantined > 0 && (
          <p className="warroom-muted">{d('quarantined', { count: options.quarantined })}</p>
        )}
        <h3>{d('reportLanguage')}</h3>
        <p className="warroom-muted">
          {!reportPath ? d('reportLanguageEmpty')
            : langStatus ? d('reportLanguageLine', {
              name: reportLanguageName(langStatus),
              stale: langStatus?.stale ? d('reportStale') : '',
            }) : d('notRecorded')}
        </p>
        <h3>{d('avatar')}</h3>
        <p className="warroom-muted">
          {avatarState === undefined ? d('notRecorded')
            : avatarState === null ? d('avatarUnknown')
              : avatarState.active ? d('avatarCustom') : d('avatarDefault')}
        </p>
      </section>
    </>
  );
}
