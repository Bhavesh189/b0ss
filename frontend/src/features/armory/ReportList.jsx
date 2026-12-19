import Button from '../../components/Button';
import Skeleton from '../../components/Skeleton';
import { EmptyState, ErrorState } from '../../components/StateMessage';
import { usePagedList } from '../../hooks/usePagedList';
import { t } from '../../i18n';
import { api } from '../../services';
import { formatRelativeDate } from '../../utils/date';
import { reportRows } from './armoryRows';
import SeverityChip from './SeverityChip';

// Your submissions on linked platforms (GET /armory/reports)
export default function ReportList({ platform }) {
  const reports = usePagedList((options) => api.armory.listReports({ platform: platform === 'all' ? undefined : platform, ...options }), [platform]);

  if (reports.isLoading && reports.items.length === 0) return <Skeleton count={3} height={56} />;
  if (reports.error && reports.items.length === 0) return <ErrorState error={reports.error} onRetry={reports.reload} />;
  if (reports.items.length === 0) return <EmptyState icon="bug" title={t('armory.noReportsTitle')} description={t('armory.noReportsBody')} />;

  return (
    <>
      <ul className="armory-list">
        {reportRows(reports.items).map((report) => (
          <li key={report.key} className="armory-row armory-row--static">
            <SeverityChip level={report.severity} />
            <span className="armory-row__main">
              <span className="armory-row__title">{report.title}</span>
              <span className="armory-row__meta">
                <span>{report.programName}</span>
                {report.state && <span>{t(`armory.reportState.${report.state}`)}</span>}
                {report.updatedAt && <span>{formatRelativeDate(report.updatedAt)}</span>}
              </span>
            </span>
          </li>
        ))}
      </ul>
      {reports.hasMore && (
        <Button variant="ghost" onClick={reports.loadMore} isLoading={reports.isLoadingMore}>
          {t('common.loadMore')}
        </Button>
      )}
    </>
  );
}
