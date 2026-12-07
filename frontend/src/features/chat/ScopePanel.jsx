import { useState } from 'react';
import Icon from '../../components/Icon';
import { t } from '../../i18n';
import './ScopePanel.css';

// True when the hunt has any scope to show: a hunt program, in-scope assets,
// or an out-of-scope list. Anything else renders nothing — no empty box.
export function hasScope(scope) {
  if (!scope) return false;
  return Boolean(scope.huntProgram) || (scope.assets?.length ?? 0) > 0 || (scope.excluded?.length ?? 0) > 0;
}

function AssetRow({ asset }) {
  return (
    <li className="scope-panel__asset">
      <span className="scope-panel__identifier">{asset.identifier}</span>
      <span className="scope-panel__meta">
        <span className="scope-panel__type">{asset.assetType}</span>
        {asset.maxSeverity && <span className="scope-panel__severity">{t('chat.scope.maxSeverity', { severity: asset.maxSeverity })}</span>}
        {asset.programName && <span className="scope-panel__program">{asset.programName}</span>}
      </span>
      {asset.instruction && <span className="scope-panel__instruction">{asset.instruction}</span>}
    </li>
  );
}

// Compact "In scope" strip under the chat header: the hunt program (when
// there is one) and how many assets are in scope. Collapsed by default;
// expanding shows every asset and, when present, what is out of scope.
export default function ScopePanel({ scope, defaultOpen = false }) {
  const [open, setOpen] = useState(defaultOpen);
  if (!hasScope(scope)) return null;
  const assets = scope.assets ?? [];
  const excluded = scope.excluded ?? [];

  return (
    <div className="scope-panel">
      <button type="button" className="scope-panel__strip" onClick={() => setOpen(!open)} aria-expanded={open}>
        <Icon name="scope" size={15} />
        <span className="scope-panel__summary">
          {scope.huntProgram && <span className="scope-panel__program-name">{scope.huntProgram.name}</span>}
          <span>{t('chat.scope.assetsInScope', { count: assets.length })}</span>
        </span>
        <Icon name="chevronDown" size={15} className={open ? 'scope-panel__chevron--open' : 'scope-panel__chevron'} />
      </button>
      {open && (
        <div className="scope-panel__details">
          <ul className="scope-panel__list">
            {assets.map((asset) => (
              <AssetRow key={`${asset.programName ?? ''}:${asset.identifier}`} asset={asset} />
            ))}
          </ul>
          {excluded.length > 0 && (
            <div className="scope-panel__excluded">
              <h2 className="scope-panel__heading">{t('chat.scope.outOfScope')}</h2>
              <ul className="scope-panel__list">
                {excluded.map((asset) => (
                  <li key={`${asset.programName ?? ''}:${asset.identifier}`} className="scope-panel__asset">
                    <span className="scope-panel__identifier">{asset.identifier}</span>
                    {asset.programName && <span className="scope-panel__program">{asset.programName}</span>}
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
