import { useId, useMemo, useState } from 'react'
import { buildZoneOptions, searchZones } from './timeZoneSearch'

interface TimeZonePickerProps {
  value: string
  onChange: (zone: string) => void
  disabled?: boolean
}

/** Results shown at once; typing more narrows the rest down. */
const MAX_RESULTS = 50

/**
 * A search box that narrows the time zones by city or country, with each
 * result a button. (A <select> list did not work here: with one result left,
 * it showed that result as already selected, so clicking it changed nothing.)
 */
export function TimeZonePicker({ value, onChange, disabled }: TimeZonePickerProps) {
  const options = useMemo(() => buildZoneOptions(), [])
  const [query, setQuery] = useState('')
  const matches = useMemo(() => searchZones(options, query), [options, query])
  const searchId = useId()
  const current = options.find((option) => option.zone === value)
  const searching = query.trim() !== ''

  function choose(zone: string) {
    setQuery('')
    if (zone !== value) onChange(zone)
  }

  return (
    <div className="tz-picker">
      <p className="tz-current">
        <strong>{value}</strong>
        {current && current.label !== value && <span className="muted"> · {current.label}</span>}
      </p>
      <label htmlFor={searchId} className="muted">
        Change it: type a country or city
      </label>
      <input
        id={searchId}
        type="search"
        className="input tz-search"
        placeholder="e.g. Canada, Paris, Tokyo"
        value={query}
        disabled={disabled}
        onChange={(event) => setQuery(event.target.value)}
        onKeyDown={(event) => {
          // Enter picks the first result, so "amman" + Enter is enough.
          if (event.key === 'Enter' && searching && matches.length > 0) {
            event.preventDefault()
            choose(matches[0].zone)
          }
        }}
        autoComplete="off"
      />
      {searching &&
        (matches.length === 0 ? (
          <p className="muted">
            No time zone matches “{query.trim()}”. Try the country, or a large city nearby.
          </p>
        ) : (
          <>
            <ul className="tz-results" aria-label="Matching time zones">
              {matches.slice(0, MAX_RESULTS).map((option) => (
                <li key={option.zone}>
                  <button
                    type="button"
                    className="tz-option"
                    title={option.zone}
                    aria-current={option.zone === value ? 'true' : undefined}
                    disabled={disabled}
                    onClick={() => choose(option.zone)}
                  >
                    {option.label}
                  </button>
                </li>
              ))}
            </ul>
            {matches.length > MAX_RESULTS && (
              <p className="muted">
                Showing {MAX_RESULTS} of {matches.length}. Type more to narrow it down.
              </p>
            )}
          </>
        ))}
    </div>
  )
}
