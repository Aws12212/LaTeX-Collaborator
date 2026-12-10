interface SwitchProps {
  checked: boolean
  onChange: (checked: boolean) => void
  label: string
  title?: string
}

/**
 * An on/off slider. Underneath it is a real checkbox (announced as a switch),
 * so it works with the keyboard and screen readers; the track and thumb are
 * only its looks.
 */
export function Switch({ checked, onChange, label, title }: SwitchProps) {
  return (
    <label className="switch" title={title}>
      <input
        type="checkbox"
        role="switch"
        checked={checked}
        onChange={(event) => onChange(event.target.checked)}
      />
      <span className="switch-track" aria-hidden="true">
        <span className="switch-thumb" />
      </span>
      <span className="switch-label">{label}</span>
    </label>
  )
}
