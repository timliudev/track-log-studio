/**
 * F7 — user-supplied display names for RC3 analog / digital channels.
 *
 * `.rcz` stores only numeric channel ids, so the importer can only name these
 * signals `rc_analog_N` / `rc_digital_N`; what each one means is known to the
 * user alone. An alias table maps that raw name to a display name and an
 * optional unit label.
 *
 * Aliasing is DISPLAY-LAYER ONLY: parsed channel keys never change (layouts,
 * channel roles, lap detection and persisted picks keep keying on the raw
 * name), units are labels with no scaling, and with an empty table every
 * function here is an identity.
 */

export interface ChannelAlias {
  /** Display name; '' keeps the raw channel name. */
  readonly name: string
  /** Unit label; '' keeps the source unit. */
  readonly unit: string
}

export type ChannelAliasTable = Readonly<Record<string, ChannelAlias>>

export interface ChannelAliasPreset {
  readonly id: string
  /** '' until the user names it (the UI shows a numbered placeholder). */
  readonly name: string
  readonly aliases: ChannelAliasTable
}

export interface ChannelAliasState {
  readonly presets: readonly ChannelAliasPreset[]
  readonly activeId: string
}

export const MAX_ALIAS_PRESETS = 20
export const MAX_ALIAS_ENTRIES = 128
export const MAX_ALIAS_NAME_LENGTH = 40
export const MAX_ALIAS_UNIT_LENGTH = 16
const MAX_CHANNEL_KEY_LENGTH = 64
const PRESET_ID = /^[A-Za-z0-9_-]{1,32}$/

/** RC3 analog/digital names, including the `_dev<N>[_<id>]` collision forms. */
const ALIASABLE = /^rc_(?:analog|digital)_\d+(?:_dev\d+(?:_\d+)?)?$/

export function isAliasableChannel(name: string): boolean {
  return name.length <= MAX_CHANNEL_KEY_LENGTH && ALIASABLE.test(name)
}

/**
 * Normalise free text before it is stored: control characters and runs of
 * whitespace become one space, `[` / `]` become parentheses (a VBO line
 * wrapped in brackets is read as a section marker) and `<` / `>` become
 * look-alikes, because chart tooltips interpolate labels into HTML and a name
 * can arrive from an imported settings file.
 */
function cleanText(value: unknown, maxLength: number): string {
  if (typeof value !== 'string') return ''
  return value
    .slice(0, 1000)
    .replace(/[\p{Cc}\p{Cs}\s]+/gu, ' ')
    .replace(/\[/g, '(')
    .replace(/\]/g, ')')
    .replace(/</g, '‹')
    .replace(/>/g, '›')
    .trim()
    .slice(0, maxLength)
    .trim()
}

export function cleanAliasName(value: unknown): string {
  return cleanText(value, MAX_ALIAS_NAME_LENGTH)
}

export function cleanAliasUnit(value: unknown): string {
  return cleanText(value, MAX_ALIAS_UNIT_LENGTH)
}

/** Keep only well-formed entries; anything else is dropped, never thrown. */
export function sanitizeAliasTable(value: unknown): ChannelAliasTable {
  if (value == null || typeof value !== 'object' || Array.isArray(value)) return {}
  const out: Record<string, ChannelAlias> = {}
  let count = 0
  for (const [key, raw] of Object.entries(value as Record<string, unknown>)) {
    if (count >= MAX_ALIAS_ENTRIES) break
    if (!isAliasableChannel(key) || raw == null || typeof raw !== 'object') continue
    const entry = raw as Record<string, unknown>
    const name = cleanAliasName(entry.name)
    const unit = cleanAliasUnit(entry.unit)
    if (!name && !unit) continue
    out[key] = { name, unit }
    count++
  }
  return out
}

export function defaultAliasState(): ChannelAliasState {
  return { presets: [{ id: 'p1', name: '', aliases: {} }], activeId: 'p1' }
}

/** Always yields a usable state: at least one preset and a valid `activeId`. */
export function sanitizeAliasState(value: unknown): ChannelAliasState {
  if (value == null || typeof value !== 'object' || Array.isArray(value)) return defaultAliasState()
  const v = value as Record<string, unknown>
  const presets: ChannelAliasPreset[] = []
  const ids = new Set<string>()
  for (const raw of Array.isArray(v.presets) ? v.presets : []) {
    if (presets.length >= MAX_ALIAS_PRESETS) break
    if (raw == null || typeof raw !== 'object') continue
    const p = raw as Record<string, unknown>
    if (typeof p.id !== 'string' || !PRESET_ID.test(p.id) || ids.has(p.id)) continue
    ids.add(p.id)
    presets.push({ id: p.id, name: cleanAliasName(p.name), aliases: sanitizeAliasTable(p.aliases) })
  }
  if (presets.length === 0) return defaultAliasState()
  const activeId = typeof v.activeId === 'string' && ids.has(v.activeId) ? v.activeId : presets[0].id
  return { presets, activeId }
}

/** True when there is anything the user would lose (worth exporting). */
export function hasAliasData(state: ChannelAliasState): boolean {
  return (
    state.presets.length > 1 ||
    state.presets.some((p) => p.name !== '' || Object.keys(p.aliases).length > 0)
  )
}

/** A label as written into a VBO `[header]` line — the VBO importer splits
 *  titles at '/' (canonical/description), so it cannot be part of a name. */
export function toVboTitle(label: string): string {
  return label.replace(/\//g, '-')
}

/** A label as written into the space-separated VBO `[column names]` line. */
export function toVboToken(label: string): string {
  return toVboTitle(label).replace(/[\s.]/g, '_')
}

/** Two labels collide when their column tokens match, ignoring case. */
function uniqueKey(label: string): string {
  return toVboToken(label).toLowerCase()
}

/** Column names the exporters themselves emit. */
const RESERVED_COLUMNS = [
  'sats',
  'time',
  'lat',
  'long',
  'velocity',
  'heading',
  'height',
  'GPS_Lat',
  'GPS_Lon',
  'GPS_Speed',
]

export function compareChannelNames(a: string, b: string): number {
  return a.localeCompare(b, 'en', { numeric: true })
}

/**
 * Raw channel name → display name, for every table entry that renames
 * something. Results are unique against each other, against the other
 * channels in `channelNames` and against the exporters' own columns: a clash
 * gets `_2`, `_3`, … Channels present in `channelNames` are served first, so
 * an entry for an absent channel never pushes a suffix onto a present one.
 */
export function resolveAliasLabels(
  table: ChannelAliasTable,
  channelNames: Iterable<string>,
): ReadonlyMap<string, string> {
  const labels = new Map<string, string>()
  const renamed = Object.keys(table).filter((raw) => table[raw].name !== '')
  if (renamed.length === 0) return labels

  const present = new Set(channelNames)
  const taken = new Set<string>()
  for (const name of present) taken.add(uniqueKey(name))
  for (const name of RESERVED_COLUMNS) taken.add(uniqueKey(name))

  renamed.sort(
    (a, b) => Number(present.has(b)) - Number(present.has(a)) || compareChannelNames(a, b),
  )
  for (const raw of renamed) {
    const wanted = table[raw].name
    let label = wanted
    // A channel may always be (re)cased as its own raw name.
    if (uniqueKey(wanted) !== uniqueKey(raw)) {
      for (let n = 2; taken.has(uniqueKey(label)); n++) label = `${wanted}_${n}`
    }
    taken.add(uniqueKey(label))
    labels.set(raw, label)
  }
  return labels
}

/** Unit label to show for `name`: the user's, else the source's. */
export function aliasUnit(
  table: ChannelAliasTable,
  name: string,
  sourceUnit: string | undefined,
): string | undefined {
  return (Object.hasOwn(table, name) && table[name].unit) || sourceUnit
}

export interface ChannelRange {
  readonly name: string
  /** Observed extremes; null when the channel has no finite sample. */
  readonly min: number | null
  readonly max: number | null
}

/** Observed min/max of every aliasable channel across `sessions`, in natural
 *  name order — shown in the editor to help identify each signal. */
export function aliasableChannelRanges(
  sessions: Iterable<{
    readonly channels: ReadonlyArray<{ readonly name: string; readonly data: ArrayLike<number> }>
  }>,
): ChannelRange[] {
  const found = new Map<string, { min: number; max: number }>()
  for (const session of sessions) {
    for (const ch of session.channels) {
      if (!isAliasableChannel(ch.name)) continue
      let range = found.get(ch.name)
      if (!range) found.set(ch.name, (range = { min: Infinity, max: -Infinity }))
      for (let i = 0; i < ch.data.length; i++) {
        const v = ch.data[i]
        if (!Number.isFinite(v)) continue
        if (v < range.min) range.min = v
        if (v > range.max) range.max = v
      }
    }
  }
  return [...found.entries()]
    .sort(([a], [b]) => compareChannelNames(a, b))
    .map(([name, r]) => ({
      name,
      min: r.min <= r.max ? r.min : null,
      max: r.min <= r.max ? r.max : null,
    }))
}
