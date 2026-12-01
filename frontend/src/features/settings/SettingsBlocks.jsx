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
export function UsageMeter({ label, used, limit, format = (value) => value.toLocaleString('en-IN') }) {
  const percent = limit ? Math.min(100, Math.round((used / limit) * 100)) : 0;
  return (
    <div className="usage-meter">
      <div className="usage-meter__top">
        <span>{label}</span>
        <span className="usage-meter__value">
          {format(used)}
          {limit ? ` / ${format(limit)}` : ''}
        </span>
      </div>
      <div className="usage-meter__track" role="meter" aria-label={label} aria-valuenow={used} aria-valuemin={0} aria-valuemax={limit ?? undefined}>
        <span className={`usage-meter__fill ${percent >= 90 ? 'usage-meter__fill--high' : ''}`} style={{ width: `${limit ? percent : 0}%` }} />
      </div>
    </div>
  );
}
