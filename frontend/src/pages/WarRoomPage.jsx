import { useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import AsyncContent from '../components/AsyncContent';
import Button from '../components/Button';
import IconButton from '../components/IconButton';
import PageHeader from '../components/PageHeader';
import Spinner from '../components/Spinner';
import { ROUTES } from '../config/app';
import { useChats } from '../context/ChatsContext';
import { useToast } from '../context/ToastContext';
import { useAsync } from '../hooks/useAsync';
import { t } from '../i18n';
import { api } from '../services';
import { formatShortDate, formatTime } from '../utils/date';
import { errorMessage } from '../utils/errors';
import { layoutGraph } from '../features/warroom/layout';
import './WarRoomPage.css';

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
const TABS = ['graph', 'chains', 'recon', 'timeline'];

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
          <div className="warroom-targets" role="tablist" aria-label={t('warRoom.target')}>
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

        <div className="segmented segmented--tabs page-tabs warroom-tabs" role="tablist">
          {TABS.map((id) => (
            <button key={id} type="button" role="tab" aria-selected={tab === id} className="segmented__item" onClick={() => setTab(id)}>
              {t(`warRoom.tabs.${id}`)}
            </button>
          ))}
        </div>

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
  const titleOf = (id) => (chats.items ?? []).find((c) => c.id === id)?.title || t('library.unknownHunt');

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
