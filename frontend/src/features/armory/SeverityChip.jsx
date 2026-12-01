import { t } from '../../i18n';

// critical / high / medium / low / none, coloured by the --sev-* tokens
export default function SeverityChip({ level = 'none' }) {
  return <span className={`severity severity--${level}`}>{t(`armory.severityLevel.${level}`)}</span>;
}
