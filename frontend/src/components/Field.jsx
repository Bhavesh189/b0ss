import { useId } from 'react';
import './Field.css';

// Label + control + optional hint/error. Works for input, textarea and select.
export function Field({ label, hint, error, children, id: givenId }) {
  const generatedId = useId();
  const id = givenId ?? generatedId;
  const describedBy = error ? `${id}-error` : hint ? `${id}-hint` : undefined;

  return (
    <div className="field">
      <label className="field__label" htmlFor={id}>
        {label}
      </label>
      {children({ id, 'aria-describedby': describedBy, 'aria-invalid': Boolean(error) || undefined })}
      {error ? (
        <p className="field__error" id={`${id}-error`}>
          {error}
        </p>
      ) : (
        hint && (
          <p className="field__hint" id={`${id}-hint`}>
            {hint}
          </p>
        )
      )}
    </div>
  );
}

export function TextField({ label, hint, error, onChange, multiline = false, autoFocus = false, ...inputProps }) {
  const Control = multiline ? 'textarea' : 'input';
  return (
    <Field label={label} hint={hint} error={error}>
      {(a11y) => (
        <Control
          // DOM autoFocus scrolls the page/panel to the field on mount;
          // focus without scrolling instead (Bhavesh: nothing moves by itself).
          ref={autoFocus ? (el) => { if (el && !el.dataset.autofocused) { el.dataset.autofocused = '1'; el.focus({ preventScroll: true }); } } : undefined}
          className={`input ${multiline ? 'input--multiline' : ''}`}
          onChange={(event) => onChange(event.target.value)}
          {...a11y}
          {...inputProps}
        />
      )}
    </Field>
  );
}

export function SelectField({ label, hint, options, onChange, ...selectProps }) {
  return (
    <Field label={label} hint={hint}>
      {(a11y) => (
        <select className="input input--select" onChange={(event) => onChange(event.target.value)} {...a11y} {...selectProps}>
          {options.map((option) => (
            <option key={option.value} value={option.value}>
              {option.label}
            </option>
          ))}
        </select>
      )}
    </Field>
  );
}
