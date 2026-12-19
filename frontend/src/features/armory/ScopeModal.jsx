import Modal from '../../components/Modal';
import Skeleton from '../../components/Skeleton';
import { ErrorState } from '../../components/StateMessage';
import { useAsync } from '../../hooks/useAsync';
import { t } from '../../i18n';
import { api } from '../../services';
import { scopeRows } from './armoryRows';
import SeverityChip from './SeverityChip';

// The full in / out of scope list of one program (GET /armory/programs/:id).
// `program` is a coerced armoryRows row with a usable id (the list
// disables junk rows); scope rows are coerced here.
export default function ScopeModal({ program, onClose }) {
  const detail = useAsync(() => (program?.idUsable ? api.armory.getProgram(program.id) : Promise.resolve(null)), [program?.id]);
  const scopes = scopeRows(detail.data?.scopes);

  return (
    <Modal isOpen={Boolean(program)} onClose={onClose} title={program ? t('armory.scopeTitle', { name: program.name }) : ''} size="lg">
      {detail.isLoading ? (
        <Skeleton count={3} height={44} />
      ) : detail.error ? (
        <ErrorState error={detail.error} onRetry={detail.reload} />
      ) : (
        <div className="scope-table-wrap">
          <table className="data-table scope-table">
            <thead>
              <tr>
                <th>{t('armory.asset')}</th>
                <th>{t('armory.type')}</th>
                <th>{t('armory.maxSeverity')}</th>
                <th>{t('armory.eligible')}</th>
              </tr>
            </thead>
            <tbody>
              {scopes.map((scope) => (
                <tr key={scope.key} className={scope.inScope ? '' : 'is-out'}>
                  <td>
                    <span className="mono">{scope.identifier}</span>
                    {!scope.inScope && <span className="tag">{t('armory.outOfScopeLabel')}</span>}
                    {scope.instruction && <span className="scope-table__note">{scope.instruction}</span>}
                  </td>
                  <td>{scope.assetType}</td>
                  <td>
                    <SeverityChip level={scope.maxSeverity} />
                  </td>
                  <td>{scope.eligibleForBounty ? t('armory.yes') : t('armory.no')}</td>
                </tr>
              ))}
            </tbody>
          </table>
          {program?.url && (
            <a className="settings-link" href={program.url} target="_blank" rel="noopener noreferrer">
              {t('armory.openOnPlatform', { platform: program.platform })}
            </a>
          )}
        </div>
      )}
    </Modal>
  );
}
