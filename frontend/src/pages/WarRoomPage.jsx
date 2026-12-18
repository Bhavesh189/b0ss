import { useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import AsyncContent from '../components/AsyncContent';
import Button from '../components/Button';
import IconButton from '../components/IconButton';
import PageHeader from '../components/PageHeader';
import Spinner from '../components/Spinner';
import Markdown from '../components/markdown/Markdown';
import { ROUTES } from '../config/app';
import { useChats } from '../context/ChatsContext';
import { useToast } from '../context/ToastContext';
import { useAsync } from '../hooks/useAsync';
import { t } from '../i18n';
import { api } from '../services';
import { formatShortDate, formatTime } from '../utils/date';
import { errorMessage } from '../utils/errors';
import { goToSafeUrl } from '../utils/url';
import { layoutGraph } from '../features/warroom/layout';
import PlanPanel from '../features/warroom/PlanPanel';
import { CVSS_METRICS, looseParseVector, parsePartialVector, setMetricInVector, draftReportMarkdown } from '../features/findings/cvss';
import { displayChatTitle } from '../features/chat/chatTitle';
import './WarRoomPage.css';
import { handleTabListKeyDown } from '../utils/tabKeys';

/*
  War Room: what B0SS mapped and found, per target.
    Attack graph  assets -> endpoints/tech -> findings, coloured by severity;
                  click a node for its evidence
    Bug chains    findings the agent combined into a bigger impact
    Recon map     the same data as an indented tree (easy to scan on a phone)
    Hunt timeline the real steps of a hunt, from its event log
  All of it is written by the agent's tools (add_graph_node, link_findings,
  propose_chain); nothing here is sample data.
*/
const TABS = ['graph', 'plan', 'chains', 'recon', 'timeline', 'findings', 'authz'];

export default function WarRoomPage() {
  const [target, setTarget] = useState(null);
  const [tab, setTab] = useState('graph');
  const [selected, setSelected] = useState(null);
  const graph = useAsync(() => api.warroom.graph({ target: target ?? undefined }), [target]);
  const data = graph.data ?? { targets: [], nodes: [], edges: [], chains: [] };

  // Default to the target with the most findings (ties: most recently active).
  useEffect(() => {
    if (target || data.targets.length < 2) return;
    const best = data.targets.reduce((a, b) => (b.findings > a.findings ? b : a), data.targets[0]);
    setTarget(best.target);
  }, [target, data.targets]);

  const selectedNode = data.nodes.find((n) => n.id === selected) ?? null;
  const removeNode = (nodeId) =>
    graph.setData((current) => ({
      ...current,
      nodes: current.nodes.filter((n) => n.id !== nodeId),
      edges: current.edges.filter((e) => e.from !== nodeId && e.to !== nodeId),
      chains: current.chains.filter((c) => !c.steps.includes(nodeId)),
    }));
  const updateChain = (chain) => graph.setData((current) => ({ ...current, chains: current.chains.map((c) => (c.id === chain.id ? { ...c, ...chain } : c)) }));

  return (
    <div className="page warroom">
      <PageHeader title={t('warRoom.title')} subtitle={t('warRoom.subtitle')} />

      <div className="segmented segmented--tabs page-tabs warroom-tabs" role="tablist" onKeyDown={handleTabListKeyDown}>
        {TABS.map((id) => (
          <button key={id} type="button" role="tab" aria-selected={tab === id} className="segmented__item" onClick={() => setTab(id)}>
            {t(`warRoom.tabs.${id}`)}
          </button>
        ))}
      </div>

      {tab === 'plan' ? (
        <PlanPanel nodes={data.nodes} />
      ) : tab === 'findings' ? (
        <FindingsTab />
      ) : tab === 'authz' ? (
        <AuthzTab nodes={data.nodes} />
      ) : (
        <AsyncContent
          isLoading={graph.isLoading && !graph.data}
          error={graph.error}
          onRetry={graph.reload}
          isEmpty={data.targets.length === 0}
          skeleton={{ count: 1, height: 360 }}
          empty={{
            title: t('warRoom.emptyTitle'),
            description: t('warRoom.emptyBody'),
            action: (
              <Link className="warroom__start" to={ROUTES.home}>
                {t('warRoom.startHunt')}
              </Link>
            ),
          }}
        >
          {data.targets.length > 1 && (
            <div className="warroom-targets" role="tablist" onKeyDown={handleTabListKeyDown} aria-label={t('warRoom.target')}>
              {data.targets.map((tg) => (
                <button
                  key={tg.target}
                  type="button"
                  role="tab"
                  aria-selected={target === tg.target}
                  className="warroom-target"
                  onClick={() => {
                    setTarget(tg.target);
                    setSelected(null);
                  }}
                >
                  {tg.worst && <span className={`sev-dot sev-dot--${tg.worst}`} aria-hidden="true" />}
                  <span className="warroom-target__name">{tg.target}</span>
                  <span className="warroom-target__count">{tg.findings}</span>
                </button>
              ))}
            </div>
          )}

          {tab === 'graph' && (
            <div className={`warroom-graph-wrap${selectedNode ? ' has-detail' : ''}`}>
              <AttackGraph data={data} target={target ?? data.targets[0]?.target} selected={selected} onSelect={setSelected} />
              {selectedNode && <NodeDetail node={selectedNode} onClose={() => setSelected(null)} onRemoved={(id) => { removeNode(id); setSelected(null); }} />}
            </div>
          )}
          {tab === 'chains' && <Chains chains={data.chains} nodes={data.nodes} onChange={updateChain} onPick={(id) => { setSelected(id); setTab('graph'); }} />}
          {tab === 'recon' && <ReconMap data={data} onPick={(id) => { setSelected(id); setTab('graph'); }} />}
          {tab === 'timeline' && <HuntTimeline nodes={data.nodes} />}
        </AsyncContent>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------

function AttackGraph({ data, target, selected, onSelect }) {
  const layout = useMemo(() => layoutGraph(data.nodes, data.edges), [data.nodes, data.edges]);
  const byId = useMemo(() => new Map(layout.nodes.map((n) => [n.id, n])), [layout.nodes]);
  const linked = useMemo(() => {
    if (!selected) return null;
    const set = new Set([selected]);
    for (const e of data.edges) {
      if (e.from === selected) set.add(e.to);
      if (e.to === selected) set.add(e.from);
    }
    return set;
  }, [selected, data.edges]);

  const severities = ['critical', 'high', 'medium', 'low', 'info'];
  return (
    <figure className="warroom-graph">
      <div className="warroom-graph__scroll">
        <svg
          className="warroom-graph__svg"
          viewBox={`0 0 ${layout.width} ${layout.height}`}
          width={layout.width}
          height={layout.height}
          role="group"
          aria-label={t('warRoom.graphLabel', { target: target ?? '' })}
        >
          <defs>
            <marker id="wr-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
              <path d="M0 0 L10 5 L0 10 z" className="warroom-edge__head" />
            </marker>
          </defs>
          {data.edges.map((e) => {
            const a = byId.get(e.from);
            const b = byId.get(e.to);
            if (!a || !b) return null;
            const dim = linked && !(linked.has(e.from) && linked.has(e.to));
            const mx = (a.x + b.x) / 2;
            return (
              <path
                key={e.id}
                className={`warroom-edge warroom-edge--${e.relation}${dim ? ' is-dim' : ''}`}
                d={`M${a.x + 14} ${a.y} C${mx} ${a.y}, ${mx} ${b.y}, ${b.x - 14} ${b.y}`}
                markerEnd={e.relation === 'chains_with' ? 'url(#wr-arrow)' : undefined}
              />
            );
          })}
          {layout.nodes.map((n) => {
            const dim = linked && !linked.has(n.id);
            const label = n.label.length > 26 ? `${n.label.slice(0, 25)}…` : n.label;
            return (
              <g
                key={n.id}
                className={`warroom-node warroom-node--${n.type}${n.severity ? ` warroom-node--${n.severity}` : ''}${selected === n.id ? ' is-selected' : ''}${dim ? ' is-dim' : ''}`}
                transform={`translate(${n.x} ${n.y})`}
                role="button"
                tabIndex={0}
                aria-pressed={selected === n.id}
                aria-label={`${t(`warRoom.types.${n.type}`)}: ${n.label}${n.severity ? `, ${t(`warRoom.severity.${n.severity}`)}` : ''}`}
                onClick={() => onSelect(selected === n.id ? null : n.id)}
                onKeyDown={(ev) => {
                  if (ev.key === 'Enter' || ev.key === ' ') {
                    ev.preventDefault();
                    onSelect(selected === n.id ? null : n.id);
                  }
                }}
              >
                <title>{n.label}</title>
                <rect className="warroom-node__hit" x="-16" y="-17" width={Math.min(236, 40 + label.length * 7.4)} height="34" rx="8" />
                {n.type === 'tech' ? <rect x="-9" y="-9" width="18" height="18" rx="4" /> : <circle r={n.type === 'finding' ? 12 : n.type === 'asset' ? 11 : 8} />}
                <text x="20" y="4">{label}</text>
              </g>
            );
          })}
        </svg>
      </div>
      <figcaption className="warroom-legend">
        <span className="warroom-legend__title">{t('warRoom.legend')}</span>
        {severities.map((s) => (
          <span key={s} className="warroom-legend__item">
            <span className={`sev-dot sev-dot--${s}`} aria-hidden="true" />
            {t(`warRoom.severity.${s}`)}
          </span>
        ))}
      </figcaption>
    </figure>
  );
}

function NodeDetail({ node, onClose, onRemoved }) {
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const remove = async () => {
    setBusy(true);
    try {
      await api.warroom.removeNode(node.id);
      onRemoved(node.id);
      toast.success(t('warRoom.nodeRemoved'));
    } catch (error) {
      toast.error(errorMessage(error));
    } finally {
      setBusy(false);
    }
  };
  return (
    <aside className="warroom-detail" aria-label={node.label}>
      <div className="warroom-detail__head">
        <span className="warroom-detail__type">{t(`warRoom.types.${node.type}`)}</span>
        <IconButton icon="close" size={16} label={t('warRoom.close')} onClick={onClose} />
      </div>
      <h2 className="warroom-detail__title">{node.label}</h2>
      {node.severity && (
        <p className="warroom-detail__badges">
          <span className={`sev-badge sev-badge--${node.severity}`}>{t(`warRoom.severity.${node.severity}`)}</span>
          {node.status && <span className="warroom-detail__status">{t(`warRoom.status.${node.status}`) || node.status}</span>}
        </p>
      )}
      <h3 className="warroom-detail__label">{t('warRoom.evidence')}</h3>
      {node.evidence ? <pre className="warroom-detail__evidence">{node.evidence}</pre> : <p className="warroom-detail__muted">{t('warRoom.noEvidence')}</p>}
      <p className="warroom-detail__muted">{formatShortDate(node.updatedAt ?? node.createdAt)}</p>
      <div className="warroom-detail__actions">
        {node.chatId && (
          <Link className="warroom-detail__link" to={ROUTES.chat(node.chatId)}>
            {t('warRoom.openHunt')}
          </Link>
        )}
        <Button size="sm" variant="ghost" onClick={remove} isLoading={busy}>
          {t('warRoom.deleteNode')}
        </Button>
      </div>
    </aside>
  );
}

function Chains({ chains, nodes, onChange, onPick }) {
  const toast = useToast();
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const set = async (chain, status) => {
    try {
      onChange(await api.warroom.setChainStatus(chain.id, status));
    } catch (error) {
      toast.error(errorMessage(error));
    }
  };
  if (!chains.length) return <p className="warroom-muted">{t('warRoom.noChains')}</p>;
  return (
    <div className="stack">
      {chains.map((c) => (
        <article key={c.id} className={`card warroom-chain warroom-chain--${c.status}`}>
          <div className="warroom-chain__top">
            <span className={`sev-badge sev-badge--${c.severity}`}>{t(`warRoom.severity.${c.severity}`)}</span>
            <span className="warroom-chain__status">{t(`warRoom.chainStatus.${c.status}`)}</span>
          </div>
          <h2 className="warroom-chain__title">{c.title}</h2>
          <ol className="warroom-chain__steps">
            {c.steps.map((sid) => {
              const n = byId.get(sid);
              return (
                <li key={sid}>
                  <button type="button" className="warroom-chain__step" onClick={() => onPick(sid)} disabled={!n}>
                    {n?.severity && <span className={`sev-dot sev-dot--${n.severity}`} aria-hidden="true" />}
                    {n?.label ?? sid}
                  </button>
                </li>
              );
            })}
          </ol>
          {c.impact && (
            <p className="warroom-chain__impact">
              <strong>{t('warRoom.chainImpact')}:</strong> {c.impact}
            </p>
          )}
          {c.status === 'proposed' && (
            <div className="warroom-chain__actions">
              <Button size="sm" variant="secondary" onClick={() => set(c, 'confirmed')}>
                {t('warRoom.confirm')}
              </Button>
              <Button size="sm" variant="ghost" onClick={() => set(c, 'rejected')}>
                {t('warRoom.reject')}
              </Button>
            </div>
          )}
        </article>
      ))}
    </div>
  );
}

/* Indented tree: assets, what hangs off them, and the findings on each. */
function ReconMap({ data, onPick }) {
  const tree = useMemo(() => {
    const kids = new Map();
    const hasParent = new Set();
    for (const e of data.edges) {
      if (e.relation === 'chains_with' || e.relation === 'leads_to') continue;
      if (!kids.has(e.from)) kids.set(e.from, []);
      kids.get(e.from).push(e.to);
      hasParent.add(e.to);
    }
    const order = { asset: 0, endpoint: 1, tech: 2, finding: 3 };
    const sort = (ids) => ids.map((id) => data.nodes.find((n) => n.id === id)).filter(Boolean).sort((a, b) => order[a.type] - order[b.type] || a.label.localeCompare(b.label));
    const roots = sort(data.nodes.filter((n) => !hasParent.has(n.id)).map((n) => n.id));
    return { roots, childrenOf: (id) => sort(kids.get(id) ?? []) };
  }, [data]);

  const render = (node, depth, seen) => {
    if (seen.has(node.id) || depth > 8) return null;
    const next = new Set(seen).add(node.id);
    const children = tree.childrenOf(node.id);
    return (
      <li key={`${node.id}-${depth}`}>
        <button type="button" className={`warroom-recon__node warroom-recon__node--${node.type}`} onClick={() => onPick(node.id)}>
          {node.severity ? <span className={`sev-dot sev-dot--${node.severity}`} aria-hidden="true" /> : <span className="warroom-recon__kind">{t(`warRoom.types.${node.type}`)}</span>}
          <span className="warroom-recon__label">{node.label}</span>
        </button>
        {children.length > 0 && <ul>{children.map((c) => render(c, depth + 1, next))}</ul>}
      </li>
    );
  };
  return <ul className="warroom-recon">{tree.roots.map((n) => render(n, 0, new Set()))}</ul>;
}

function HuntTimeline({ nodes }) {
  const chats = useChats();
  // Hunts that touched this target first, then every other hunt.
  const huntIds = useMemo(() => {
    const touched = [...new Set(nodes.map((n) => n.chatId).filter(Boolean))];
    const rest = (chats.items ?? []).map((c) => c.id).filter((id) => !touched.includes(id));
    return [...touched, ...rest];
  }, [nodes, chats.items]);
  const [chatId, setChatId] = useState(null);
  const active = chatId ?? huntIds[0] ?? null;
  const steps = useAsync(() => (active ? api.warroom.timeline(active) : Promise.resolve([])), [active]);
  const titleOf = (id) => displayChatTitle((chats.items ?? []).find((c) => c.id === id)?.title) || t('library.unknownHunt');

  if (!huntIds.length) return <p className="warroom-muted">{t('warRoom.noHunts')}</p>;
  return (
    <div className="warroom-timeline">
      <label className="warroom-timeline__pick">
        <span>{t('warRoom.pickHunt')}</span>
        <select value={active ?? ''} onChange={(e) => setChatId(e.target.value)}>
          {huntIds.map((id) => (
            <option key={id} value={id}>
              {titleOf(id)}
            </option>
          ))}
        </select>
      </label>
      {steps.isLoading ? (
        <Spinner />
      ) : steps.data?.length ? (
        <ol className="warroom-timeline__list">
          {steps.data.map((s, i) => (
            <li key={`${s.at}-${i}`} className={`warroom-timeline__step warroom-timeline__step--${s.kind}`}>
              <span className="warroom-timeline__label">{s.label}</span>
              {s.at && <time dateTime={s.at}>{formatTime(s.at)}</time>}
            </li>
          ))}
        </ol>
      ) : (
        <p className="warroom-muted">{t('warRoom.noTimeline')}</p>
      )}
      {active && (
        <Link className="warroom-detail__link" to={ROUTES.chat(active)}>
          {t('warRoom.openHunt')}
        </Link>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Findings tab: the finding nodes as a list (severity filter, detail panel
// with CVSS + report preview) and a CVSS v3.1 calculator. Nothing here is
// sample data: with no findings the list is empty.


// ---------------------------------------------------------------------------
// Authz matrix tab (Cycle 5): read-only who-may-reach-what per hunt.
// Leak/suspected are unverified signals until a blind pair passes.

function AuthzTab({ nodes }) {
  const chats = useChats();
  const huntIds = useMemo(() => {
    const touched = [...new Set((nodes ?? []).map((n) => n.chatId).filter(Boolean))];
    const rest = (chats.items ?? []).map((c) => c.id).filter((id) => !touched.includes(id));
    return [...touched, ...rest];
  }, [nodes, chats.items]);
  const [chatId, setChatId] = useState(null);
  const active = chatId ?? huntIds[0] ?? null;
  const matrix = useAsync(
    () => (active ? api.findings.authzMatrix(active) : Promise.resolve(null)),
    [active],
  );
  const titleOf = (id) => displayChatTitle((chats.items ?? []).find((c) => c.id === id)?.title) || t('library.unknownHunt');
  const rows = matrix.data?.rows ?? [];
  const summary = matrix.data?.summary ?? null;

  if (!huntIds.length) return <p className="warroom-muted">{t('warRoom.noHunts')}</p>;
  return (
    <div className="authz-matrix">
      <label className="warroom-timeline__pick">
        <span>{t('warRoom.pickHunt')}</span>
        <select value={active ?? ''} onChange={(e) => setChatId(e.target.value)}>
          {huntIds.map((id) => (
            <option key={id} value={id}>{titleOf(id)}</option>
          ))}
        </select>
      </label>
      <p className="warroom-muted">{t('warRoom.authz.unverified')}</p>
      {summary && (
        <p className="findings-summary">
          {t('warRoom.authz.state.allowed')}: <strong>{summary.allowed}</strong>
          {' · '}{t('warRoom.authz.state.denied')}: <strong>{summary.denied}</strong>
          {' · '}{t('warRoom.authz.state.leak')}: <strong>{summary.leak}</strong>
          {' · '}{t('warRoom.authz.state.suspected')}: <strong>{summary.suspected}</strong>
          {' · '}{t('warRoom.authz.state.unknown')}: <strong>{summary.unknown}</strong>
        </p>
      )}
      {matrix.isLoading ? (
        <Spinner />
      ) : rows.length ? (
        <div className="authz-matrix__scroll">
          <table className="authz-matrix__table">
            <thead>
              <tr>
                <th>{t('warRoom.authz.resource')}</th>
                <th>{t('warRoom.authz.owner')}</th>
                <th>{t('warRoom.authz.sensitivity')}</th>
                <th>unauth</th><th>A</th><th>B</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => (
                <tr key={row.resourceKey}>
                  <td className="authz-matrix__resource">{row.method} {row.host}{row.pathTemplate}</td>
                  <td>{row.ownerActor}</td>
                  <td>{row.sensitivity}</td>
                  {row.cells.map((cell) => (
                    <td key={cell.actor}>
                      <span className={`authz-cell authz-cell--${cell.state}`}>
                        {t(`warRoom.authz.state.${cell.state}`)}
                        {cell.stale ? ` (${t('warRoom.authz.stale')})` : ''}
                        {cell.closed ? ` (${t('warRoom.authz.closed')})` : ''}
                      </span>
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <p className="warroom-muted">{t('warRoom.authz.empty')}</p>
      )}
    </div>
  );
}

const FINDING_SEVERITIES = ['critical', 'high', 'medium', 'low', 'info'];

function FindingsTab() {
  const [severity, setSeverity] = useState('all');
  const [selectedId, setSelectedId] = useState(null);
  const [vector, setVector] = useState('');
  const calcInputRef = useRef(null);
  const list = useAsync(() => api.findings.list({ severity: severity === 'all' ? undefined : severity }), [severity]);
  const items = list.data?.items ?? [];
  const summary = list.data?.summary ?? null;
  const selected = items.find((f) => f.id === selectedId) ?? null;

  const useInCalculator = (value) => {
    setVector(value);
    calcInputRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    calcInputRef.current?.focus({ preventScroll: true });
  };

  return (
    <div className="findings">
      <CvssCalculator vector={vector} onVectorChange={setVector} inputRef={calcInputRef} />

      {summary && (
        <p className="findings-summary">
          {t('warRoom.status.confirmed')}: <strong>{summary.confirmed}</strong>
          {' · '}
          {t('warRoom.status.suspected')}: <strong>{summary.suspected}</strong>
        </p>
      )}

      <div className="findings-filters" role="group" aria-label={t('warRoom.legend')}>
        {['all', ...FINDING_SEVERITIES].map((s) => (
          <button key={s} type="button" aria-pressed={severity === s} className={`findings-chip${severity === s ? ' is-active' : ''}`} onClick={() => { setSeverity(s); setSelectedId(null); }}>
            {s !== 'all' && <span className={`sev-dot sev-dot--${s}`} aria-hidden="true" />}
            {s === 'all' ? t('warRoom.findings.filterAll') : t(`warRoom.severity.${s}`)}
          </button>
        ))}
      </div>

      <AsyncContent
        isLoading={list.isLoading && !list.data}
        error={list.error}
        onRetry={list.reload}
        isEmpty={items.length === 0}
        skeleton={{ count: 3, height: 64 }}
        empty={{ title: t('warRoom.findings.emptyTitle'), description: t('warRoom.findings.emptyBody') }}
      >
        <ul className="findings-list">
          {items.map((f) => (
            <li key={f.id}>
              <button type="button" className={`findings-item${selectedId === f.id ? ' is-selected' : ''}`} onClick={() => setSelectedId(selectedId === f.id ? null : f.id)} aria-pressed={selectedId === f.id}>
                <span className={`sev-badge sev-badge--${f.severity}`}>{t(`warRoom.severity.${f.severity}`)}</span>
                <span className="findings-item__label">{f.label}</span>
                <span className="findings-item__meta">
                  {f.cvssScore != null ? (
                    <span className="findings-item__cvss">
                      {t('warRoom.findings.scoreLabel')}: <strong>{f.cvssScore.toFixed(1)}</strong>
                    </span>
                  ) : (
                    <span>{t('warRoom.findings.notScored')}</span>
                  )}
                  {['suspected', 'confirmed'].includes(f.status) && <span className="findings-item__status">{t(`warRoom.status.${f.status}`)}</span>}
                  {f.target && <span className="findings-item__target">{f.target}</span>}
                </span>
              </button>
            </li>
          ))}
        </ul>
      </AsyncContent>

      {selected && <FindingDetail finding={selected} onClose={() => setSelectedId(null)} onUseVector={useInCalculator} />}
    </div>
  );
}

/*
  CVSS v3.1 calculator: type (or build) a vector, the server scores it.
  The request is debounced and only sent once the vector parses loosely
  client-side; a 400 from the API shows the API's own error text.
*/
function CvssCalculator({ vector, onVectorChange, inputRef }) {
  const [result, setResult] = useState(null);
  const [calcError, setCalcError] = useState(null);
  const [checking, setChecking] = useState(false);
  const picked = parsePartialVector(vector);

  useEffect(() => {
    const trimmed = vector.trim();
    if (!looseParseVector(trimmed)) {
      setResult(null);
      setCalcError(null);
      setChecking(false);
      return undefined;
    }
    setChecking(true);
    let alive = true;
    const timer = setTimeout(() => {
      api.findings
        .cvss(trimmed)
        .then((r) => {
          if (!alive) return;
          setResult(r);
          setCalcError(null);
        })
        .catch((e) => {
          if (!alive) return;
          setResult(null);
          setCalcError(e);
        })
        .finally(() => {
          if (alive) setChecking(false);
        });
    }, 400);
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, [vector]);

  return (
    <section className="card findings-calc" aria-label={t('warRoom.findings.calculatorTitle')}>
      <h2 className="findings-calc__title">{t('warRoom.findings.calculatorTitle')}</h2>
      <p className="warroom-muted">{t('warRoom.findings.calculatorBody')}</p>
      <label className="findings-calc__field">
        <span>{t('warRoom.findings.vectorLabel')}</span>
        <input
          ref={inputRef}
          type="text"
          value={vector}
          onChange={(e) => onVectorChange(e.target.value)}
          placeholder={t('warRoom.findings.vectorPlaceholder')}
          spellCheck={false}
          autoComplete="off"
          className="findings-calc__input"
        />
      </label>
      <p className="warroom-muted">{t('warRoom.findings.vectorHint')}</p>
      <div className="findings-calc__metrics">
        {CVSS_METRICS.map((m) => (
          <div key={m.key} className="findings-calc__metric">
            <span className="findings-calc__metric-label" title={m.label}>
              {m.key}
            </span>
            <span className="findings-calc__values">
              {m.values.map(([value, label]) => (
                <button key={value} type="button" aria-pressed={picked[m.key] === value} className={`findings-calc__value${picked[m.key] === value ? ' is-active' : ''}`} onClick={() => onVectorChange(setMetricInVector(vector, m.key, value))} title={`${m.label}: ${label}`}>
                  {value}
                </button>
              ))}
            </span>
          </div>
        ))}
      </div>
      <div className="findings-calc__result" aria-live="polite">
        {checking ? (
          <Spinner />
        ) : result ? (
          <>
            <span className="findings-calc__score">{result.score.toFixed(1)}</span>
            <span className={`sev-badge sev-badge--${result.severity}`}>{t(`warRoom.severity.${result.severity}`)}</span>
            <span className="warroom-muted">{result.vector}</span>
          </>
        ) : calcError ? (
          <span className="findings-calc__error">{errorMessage(calcError)}</span>
        ) : (
          <span className="warroom-muted">{t('warRoom.findings.noScore')}</span>
        )}
      </div>
    </section>
  );
}

function FindingDetail({ finding, onClose, onUseVector }) {
  const toast = useToast();
  const report = useAsync(() => loadReport(finding), [finding.id]);
  const markdown = report.data?.markdown ?? '';
  const isFile = report.data?.source === 'file';

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(markdown);
      toast.success(t('warRoom.findings.copied'));
    } catch (error) {
      toast.error(errorMessage(error));
    }
  };

  const download = async () => {
    try {
      if (isFile) {
        const { url } = await api.library.getDownloadUrl(report.data.fileId);
        goToSafeUrl(url);
      } else {
        const blob = new Blob([markdown], { type: 'text/markdown' });
        const url = URL.createObjectURL(blob);
        const link = document.createElement('a');
        link.href = url;
        link.download = `${finding.label.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'finding'}.md`;
        link.click();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
      }
    } catch (error) {
      toast.error(errorMessage(error));
    }
  };

  return (
    <aside className="warroom-detail findings-detail" aria-label={finding.label}>
      <div className="warroom-detail__head">
        <span className="warroom-detail__type">{t('warRoom.types.finding')}</span>
        <IconButton icon="close" size={16} label={t('warRoom.close')} onClick={onClose} />
      </div>
      <h2 className="warroom-detail__title">{finding.label}</h2>
      <p className="warroom-detail__badges">
        <span className={`sev-badge sev-badge--${finding.severity}`}>{t(`warRoom.severity.${finding.severity}`)}</span>
        {finding.status && <span className="warroom-detail__status">{t(`warRoom.status.${finding.status}`) || finding.status}</span>}
      </p>
      {finding.target && (
        <p className="warroom-detail__muted">
          {t('warRoom.findings.target')}: {finding.target}
        </p>
      )}

      <h3 className="warroom-detail__label">{t('warRoom.findings.scoreLabel')}</h3>
      {finding.cvssVector ? (
        <p className="findings-detail__cvss">
          <span className="findings-calc__score">{finding.cvssScore.toFixed(1)}</span>
          <span className={`sev-badge sev-badge--${finding.cvssSeverity}`}>{t(`warRoom.severity.${finding.cvssSeverity}`)}</span>
          <code className="findings-detail__vector">{finding.cvssVector}</code>
          <Button size="sm" variant="ghost" onClick={() => onUseVector(finding.cvssVector)}>
            {t('warRoom.findings.openInCalculator')}
          </Button>
        </p>
      ) : (
        <p className="warroom-detail__muted">
          {t('warRoom.findings.notScored')}{' '}
          <button type="button" className="warroom-detail__link" onClick={() => onUseVector('CVSS:3.1/')}>
            {t('warRoom.findings.openInCalculator')}
          </button>
        </p>
      )}

      <h3 className="warroom-detail__label">{t('warRoom.evidence')}</h3>
      {finding.evidence ? <pre className="warroom-detail__evidence">{finding.evidence}</pre> : <p className="warroom-detail__muted">{t('warRoom.noEvidence')}</p>}

      <h3 className="warroom-detail__label">{t('warRoom.findings.reportTitle')}</h3>
      {report.isLoading ? (
        <Spinner />
      ) : report.error ? (
        <p className="findings-calc__error">{errorMessage(report.error)}</p>
      ) : (
        <>
          <p className="warroom-detail__muted">{isFile ? `${t('warRoom.findings.reportFile')}: ${report.data.name}` : t('warRoom.findings.reportDraft')}</p>
          <div className="findings-detail__report">
            <Markdown text={markdown} />
          </div>
          <div className="warroom-detail__actions">
            <Button size="sm" variant="secondary" onClick={copy} disabled={!markdown}>
              {t('warRoom.findings.copyMarkdown')}
            </Button>
            <Button size="sm" variant="ghost" onClick={download} disabled={!markdown}>
              {isFile ? t('warRoom.findings.downloadReport') : t('warRoom.findings.downloadMd')}
            </Button>
          </div>
        </>
      )}

      <p className="warroom-detail__muted">{formatShortDate(finding.updatedAt ?? finding.createdAt)}</p>
      {finding.chatId && (
        <Link className="warroom-detail__link" to={ROUTES.chat(finding.chatId)}>
          {t('warRoom.openHunt')}
        </Link>
      )}
    </aside>
  );
}

/*
  Report preview for one finding: the first attached .md file wins
  (previewed through the Library); anything else falls back to a draft
  report built from the finding's own fields.
*/
async function loadReport(finding) {
  for (const fileId of finding.fileIds ?? []) {
    try {
      const preview = await api.library.preview(fileId);
      if (preview?.name?.toLowerCase().endsWith('.md')) return { source: 'file', name: preview.name, fileId, markdown: preview.text };
    } catch {
      // Not a previewable .md file — try the next attachment, else draft.
    }
  }
  return { source: 'draft', markdown: draftReportMarkdown(finding) };
}
