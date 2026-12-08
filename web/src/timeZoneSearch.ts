// Finding time zones by city or country.
//
// Zone names already contain a city ("America/Toronto"), so cities match
// directly. Browsers do not know which zones belong to which country, so that
// comes from IANA's zone.tab (timeZoneCountries.ts). Country names come from
// the browser, in the person's own language as well as English, so "Canada"
// and "Kanada" both work.
import { ZONE_COUNTRIES } from './timeZoneCountries'

export interface ZoneOption {
  /** The IANA name stored on the server, e.g. "America/Toronto". */
  zone: string
  /** What the person sees, e.g. "Toronto — Canada (Eastern - ON & QC (most areas))". */
  label: string
  /** Everything a search can match, normalised. */
  searchText: string
}

/** Lower case, accents removed, "_" and "/" as spaces: "São_Paulo" → "sao paulo". */
function normalize(text: string): string {
  return text
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .replace(/[_/]/g, ' ')
    .toLowerCase()
}

function regionNamer(locale: string): Intl.DisplayNames | null {
  try {
    return new Intl.DisplayNames([locale], { type: 'region' })
  } catch {
    return null
  }
}

function browserZones(): string[] {
  try {
    return Intl.supportedValuesOf('timeZone')
  } catch {
    return []
  }
}

/** Every time zone the browser knows, with what it can be found by. Built once. */
export function buildZoneOptions(locale = navigator.language): ZoneOption[] {
  const local = regionNamer(locale)
  const english = regionNamer('en')
  const byZone = new Map<string, { countries: string[]; notes: string[] }>()
  const entry = (zone: string) => {
    let found = byZone.get(zone)
    if (!found) {
      found = { countries: [], notes: [] }
      byZone.set(zone, found)
    }
    return found
  }
  for (const [zone, country, note] of ZONE_COUNTRIES) {
    const found = entry(zone)
    found.countries.push(country)
    if (note) found.notes.push(note)
  }
  for (const zone of browserZones()) entry(zone)
  entry('UTC')

  const options: ZoneOption[] = []
  for (const [zone, { countries, notes }] of byZone) {
    const city = zone.split('/').at(-1)!.replace(/_/g, ' ')
    const countryNames = countries.flatMap((code) => {
      const names = [local?.of(code), english?.of(code)].filter((name): name is string => !!name)
      return [...new Set(names)]
    })
    const shownCountry = countries.map((code) => local?.of(code) ?? code).join(', ')
    const label =
      (shownCountry ? `${city} — ${shownCountry}` : zone) + (notes.length ? ` (${notes.join('; ')})` : '')
    options.push({
      zone,
      label,
      searchText: normalize([zone, ...countries, ...countryNames, ...notes].join(' ')),
    })
  }
  return options.sort((a, b) => a.label.localeCompare(b.label))
}

/**
 * The options matching `query`. Every word typed must appear somewhere, so
 * "canada toronto" narrows further than "canada".
 */
export function searchZones(options: ZoneOption[], query: string): ZoneOption[] {
  const words = normalize(query).split(/\s+/).filter(Boolean)
  if (words.length === 0) return options
  return options.filter((option) => words.every((word) => option.searchText.includes(word)))
}
