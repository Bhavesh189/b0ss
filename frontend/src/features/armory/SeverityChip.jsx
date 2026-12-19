import { t } from '../../i18n';
import { severityLevel } from './armoryRows';

// critical / high / medium / low / none, coloured by the --sev-* tokens
export default function SeverityChip({ level = 'none' }) {
  const safe = severityLevel(level);
  return <span className={`severity severity--${safe}`}>{t(`armory.severityLevel.${safe}`)}</span>;
}
