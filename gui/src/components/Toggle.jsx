export default function Toggle({
  checked = false,
  onChange,
  disabled = false,
  label = null,
  ariaLabel,
  variant = "accent",
}) {
  const isChecked = Boolean(checked);

  return (
    <label
      className={`toggle toggle--${variant}${disabled ? " toggle--disabled" : ""}`}
    >
      <input
        type="checkbox"
        role="switch"
        checked={isChecked}
        aria-checked={isChecked}
        aria-label={label ? undefined : ariaLabel}
        disabled={disabled}
        onChange={(event) => onChange?.(event.target.checked)}
      />
      <span className="toggle__track" aria-hidden="true">
        <span className="toggle__thumb" />
      </span>
      {label && <span className="toggle__label">{label}</span>}
    </label>
  );
}
