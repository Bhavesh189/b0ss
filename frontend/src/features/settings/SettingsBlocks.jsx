/*
  Layout primitives shared by every settings section, so each section file
  only describes *what* it shows:

    <SettingsGroup title="Password" description="…">
      <SettingsRow label="Change password" hint="…"><Button /></SettingsRow>
    </SettingsGroup>
*/
export function SettingsSectionHeader({ title, description }) {
  return (
    <header className="settings-section__header">
      <h2>{title}</h2>
      {description && <p>{description}</p>}
    </header>
  );
}

export function SettingsGroup({ title, description, action, children, tone }) {
  return (
    <section className={`settings-group ${tone ? `settings-group--${tone}` : ''}`}>
      {(title || action) && (
        <header className="settings-group__header">
          <div>
            {title && <h3>{title}</h3>}
            {description && <p>{description}</p>}
          </div>
          {action}
        </header>
      )}
      <div className="settings-group__body">{children}</div>
    </section>
  );
}

export function SettingsRow({ label, hint, htmlFor, children }) {
  const Label = htmlFor ? 'label' : 'span';
  return (
    <div className="settings-row">
      <div className="settings-row__text">
        <Label className="settings-row__label" htmlFor={htmlFor}>
          {label}
        </Label>
        {hint && <span className="settings-row__hint">{hint}</span>}
      </div>
      <div className="settings-row__control">{children}</div>
    </div>
  );
}

// A calm inline note, e.g. "Available after launch". Never styled as an error.
export function SettingsNote({ icon, children }) {
  return (
    <p className="settings-note">
      {icon}
      <span>{children}</span>
    </p>
  );
}

// Horizontal meter for usage numbers. `limit` null means unlimited.
// Junk used/limit from a partial payload reads as 0 / unlimited, never
// NaN% or a negative bar.
export function UsageMeter({ label, used, limit, format = (value) => value.toLocaleString('en-IN') }) {
  const safeUsed = typeof used === 'number' && Number.isFinite(used) && used > 0 ? Math.floor(used) : 0;
  const safeLimit = typeof limit === 'number' && Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : null;
  const percent = safeLimit ? Math.min(100, Math.round((safeUsed / safeLimit) * 100)) : 0;
  return (
    <div className="usage-meter">
      <div className="usage-meter__top">
        <span>{label}</span>
        <span className="usage-meter__value">
          {format(safeUsed)}
          {safeLimit ? ` / ${format(safeLimit)}` : ''}
        </span>
      </div>
      <div className="usage-meter__track" role="meter" aria-label={label} aria-valuenow={safeUsed} aria-valuemin={0} aria-valuemax={safeLimit ?? undefined}>
        <span className={`usage-meter__fill ${percent >= 90 ? 'usage-meter__fill--high' : ''}`} style={{ width: `${percent}%` }} />
      </div>
    </div>
  );
}
