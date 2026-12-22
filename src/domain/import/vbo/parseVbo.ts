/**
 * VBO (RaceBox / VBOX) importer — the inverse of {@link convertToVbo}.
 *
 * Parses a `.vbo` file (Circuit Tools `_ct` original-ECU-name flavour, or
 * RaceChrono `_rc` rc_-identifier flavour) into a {@link LogSession}. The four
 * sections used are `[header]` (one channel title per line), `[channel units]`
 * (one unit per line, parallel to header), `[column names]` (a single
 * space-separated line of column tokens) and `[data]` (space-separated numeric
 * rows). The 7 fixed GPS base columns are `sats time lat long velocity heading
 * height`; remaining columns become telemetry channels.
 *
 * Two more sections (B135, RaceChrono-exported VBOs / the `u6can` converter)
 * feed `LogMeta` rather than channels: `[session data]`'s `name <value>` line
 * → `meta.sessionName`, and `[laptiming]`'s `Start <lonA> <latA> <lonB> <latB>
 * [¬ label]` line → `meta.startFinishLine` (see `parseLaptimingStartLine` for
 * the unit conversion, same convention as the `long` column below). Other
 * `[laptiming]` lines (e.g. `Split ...` sector splits) are ignored.
 *
 * Coordinate inversion mirrors the exporter exactly so a round-trip is faithful:
 *   exporter wrote `lat * 60`  → importer reads  `GPS_Lat = lat_minutes / 60`
 *   exporter wrote `lon * -60` → importer reads  `GPS_Lon = -long_minutes / 60`
 *     (VBOX convention: +longitude minutes = West)
 *
 * B136: when `[channel units]` supplies nothing for a telemetry column (the
 * whole section can be absent, or a positional entry can be blank), a
 * Circuit Tools name-suffix heuristic tries to recover the unit from the
 * column name instead (`EngineRPM_rpm` → `'rpm'`) — see {@link
 * NAME_SUFFIX_UNITS} and `unitAt()` below for the full rationale and
 * precedence rule.
 */
import { LogSession } from '@/domain/model/LogSession'
import type { Channel, LogMeta } from '@/domain/model/types'
import { canonicalName, descriptionOf } from '@/domain/parsing/canonical'
import { decodeExportMetadata, type ExportMetadata } from '@/domain/export/metadata'
import { float64Data, newChannelData } from '@/domain/model/channelData'

/** The 7 fixed VBO GPS column tokens, in order. */
const BASE_TOKENS = ['sats', 'time', 'lat', 'long', 'velocity', 'heading', 'height'] as const

/**
 * B136 — VBO name-suffix unit heuristic (FALLBACK ONLY, never an override).
 *
 * The Circuit Tools flavour of `.vbo` (the `u6can` merge tool, e.g.
 * `lihpao_20260816_ct_full.vbo`) sometimes omits `[channel units]` ENTIRELY
 * and encodes the unit as a suffix on the column name instead:
 * `EngineRPM_rpm`, `CoolantTemp_degC`, `YawRate_degps`,
 * `IntakeManifoldPressure_kPa`, `ThrottleDemand_pct`, `SteeringAngle_deg`,
 * `LateralAccel_g`, `PhoneMagX_uT`, `Odometer_km`, `WheelSpeedFL_kmh`. With no
 * `[channel units]` entry every one of those channels would otherwise import
 * with a blank `unit`, so axis labels and cursor readouts show nothing.
 *
 * User decision (B136, 2026-08-21, docs/ISSUES.md): fill ONLY `unit`, never
 * touch the channel NAME (`rawName`/`description` either) — `EngineRPM_rpm`
 * keeps that exact name. Two reasons, both load-bearing:
 *   1. Channel names are the KEYS of B134's device-wide user override table
 *      (`stores/channelRoleStore.ts`, `channelName → role`). Renaming a
 *      channel on re-import would silently orphan a mapping the user already
 *      saved against the old (suffixed) name.
 *   2. Stripping a suffix like `_g` risks colliding with a genuine name
 *      ending — there is no way to know from the name alone whether `_g` is
 *      a unit here or, say, a generation/revision tag the manufacturer chose.
 *
 * Precedence (see `unitAt()`): this is a FALLBACK. It only runs once a
 * positional `[channel units]` value is confirmed ABSENT for that column (no
 * section, short section, or a blank positional entry) — any explicit unit
 * from that section always wins untouched, never gets overridden.
 *
 * False-positive guard: every suffix below is matched case-insensitively but
 * requires the token to literally END with `_<suffix>` — an underscore
 * immediately before the suffix, and nothing after it. This single rule does
 * a lot of work: `AcCompressorClutch_10Hz` (real column in the reference
 * file) does NOT match `_hz`, because the character right before `Hz` is `0`,
 * not `_`; `SteeringAngle_deg` does NOT also match `_g`, because the
 * character right before the final `g` is `e`, not `_`. That boundary is
 * exactly what makes the five single-letter suffixes below safe enough to
 * include (`_g`/`_m`/`_s`/`_v`/`_a` are all in B136's "recognise at minimum"
 * list) — a false hit would require some OTHER real channel to end in a
 * literal `_g`/`_m`/`_s`/`_v`/`_a` segment that means something unrelated,
 * which is rare for underscore-delimited ECU/CAN naming and did not occur
 * against any existing fixture channel name (checked by grep across
 * `test/fixtures/`; the VBO golden fixtures don't exercise this fallback at
 * all regardless, because they always carry a fully-populated `[channel
 * units]` section — see the module test file for the explicit assertion).
 *
 * Unit spelling: chosen to match the closest EXISTING precedent elsewhere in
 * this codebase rather than invent new ones (grepped
 * `domain/export/vbo/semantic.ts`, `domain/import/rcz/parseRczCore.ts`, and
 * this file's own hand-written units below). One spelling is deliberate
 * rather than copied: `_deg` maps to plain `'deg'` (semantic.ts's
 * `SA`/`TC_Lean_Angle` convention for a general vehicle-angle channel), NOT
 * `'°'` — `'°'` is used consistently, across every importer in this
 * codebase, ONLY for the three GPS channels (`GPS_Lat`/`GPS_Lon`/
 * `GPS_Course`), never for an arbitrary vehicle angle like steering angle.
 * Ordered longest-suffix-first defensively (matching stops at the first hit);
 * in practice no two entries below are suffixes of one another, so the order
 * doesn't currently change any result, but it protects a future addition
 * from silently shadowing a more specific existing entry.
 */
const NAME_SUFFIX_UNITS: ReadonlyArray<readonly [suffix: string, unit: string]> = [
  ['_degps', 'deg/s'], // TC_Xangle_dps etc. — semantic.ts
  ['_degc', 'degC'], // T_Eng / T_Air_indx — semantic.ts
  ['_degf', 'degF'], // analogous Fahrenheit spelling — no existing precedent, same pattern
  ['_kmh', 'km/h'], // GPS_Speed (this file) / Vehicle_Speed — semantic.ts
  ['_kph', 'km/h'], // same physical unit, alternate spelling
  ['_mph', 'mph'], // conventional abbreviation, unambiguous
  ['_mps', 'm/s'], // meters/second, mirrors the existing 'deg/s' spelling pattern
  ['_kpa', 'kPa'], // this file's own reference flavour spells it this way
  ['_bar', 'bar'],
  ['_psi', 'psi'],
  ['_pct', '%'], // TPS_Percent — semantic.ts
  ['_rpm', 'rpm'], // RPM — semantic.ts
  ['_deg', 'deg'], // SA / TC_Lean_Angle — semantic.ts (see note above: NOT '°')
  ['_ms', 'm/s'],
  ['_ut', 'µT'], // magnetometer ids 28-30 — parseRczCore.ts (only existing precedent)
  ['_km', 'km'],
  ['_nm', 'Nm'], // Torque — semantic.ts
  ['_hz', 'Hz'],
  ['_g', 'g'], // TC_Xforce/Yforce/Zforce — semantic.ts (this importer is documented
  // above as the inverse of that same exporter, so its lowercase 'g' is the
  // precedent that round-trips, not the RCZ importer's unrelated uppercase 'G')
  ['_m', 'm'], // GPS_Altitude — this file's own convention
  ['_s', 's'], // GPS_UTC_ss — this file's own convention
  ['_v', 'V'], // Volt_Batt — semantic.ts
  ['_a', 'A'], // Amps, SI symbol (uppercase, mirrors 'V')
]

/** B136 fallback: infer a unit from a column-name suffix (`EngineRPM_rpm` →
 *  `'rpm'`), or undefined when nothing matches. See {@link NAME_SUFFIX_UNITS}
 *  for the full table and false-positive-guard rationale. */
function inferUnitFromNameSuffix(token: string): string | undefined {
  const lower = token.toLowerCase()
  for (const [suffix, unit] of NAME_SUFFIX_UNITS) {
    if (lower.endsWith(suffix)) return unit
  }
  return undefined
}

/**
 * Safety cap on the total grid size (`columns × rows`) we will allocate.
 *
 * The grid is stored as one `Float32Array` per column, so the float count is
 * `ncol * n`. Both factors are attacker-controlled and *independent*: a crafted
 * file can pair one enormous `[column names]` line with many tiny `[data]`
 * lines, making `ncol * n` grow ~quadratically in the (small) file size — an
 * in-parser amplification bomb that would OOM the tab. The largest real logs
 * are tens of columns × a few hundred-thousand rows (well under 1e8 cells), so
 * this very generous ceiling never rejects a genuine file while refusing the
 * pathological case with a clear error (mirrors the zip-bomb guard in zip.ts).
 */
const MAX_GRID_CELLS = 500_000_000 // 500M floats ≈ 2 GB of Float32

/**
 * M9 P2: `MAX_GRID_CELLS` only catches the ncol×n allocation AFTER
 * `splitSections` has already turned the whole file into a `lines` array and
 * a per-line token array — a raw file that is simply huge (no clever
 * quadratic shape, just enormous) still pays that cost before the grid
 * guard ever runs. Reject on raw character count first; 200M characters is
 * far beyond the largest real VBO logs (a few hundred columns × a few
 * hundred-thousand rows is at most a few tens of MB of text).
 */
const MAX_VBO_TEXT_CHARS = 200_000_000

interface Sections {
  header: string[]
  units: string[]
  columns: string[]
  dataLines: string[]
  /** The "File created on DD/MM/YYYY at HH:MM:SS" preamble line, if present. */
  createdLine: string | null
  comments: string[]
  /** Raw lines of the `[session data]` section (e.g. `name LihPao Full`), if present. */
  sessionData: string[]
  /** Raw lines of the `[laptiming]` section (e.g. the `Start ...` line), if present. */
  laptiming: string[]
}

/** Split the raw text into VBO sections. Lines are CR/LF tolerant. */
function splitSections(text: string): Sections {
  const lines = text.split(/\r?\n/)
  const out: Sections = {
    header: [],
    units: [],
    columns: [],
    dataLines: [],
    createdLine: null,
    comments: [],
    sessionData: [],
    laptiming: [],
  }
  let section = 'preamble'
  for (const raw of lines) {
    const line = raw
    const trimmed = line.trim()
    if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
      section = trimmed.toLowerCase()
      continue
    }
    switch (section) {
      case 'preamble':
        if (out.createdLine === null && /^File created on /i.test(trimmed)) {
          out.createdLine = trimmed
        }
        break
      case '[header]':
        if (trimmed) out.header.push(trimmed)
        break
      case '[channel units]':
        // Keep blank entries too: this section is positional (parallel to
        // [header]/[column names]), so discarding one would shift every later
        // channel's unit onto the wrong column.
        out.units.push(trimmed)
        break
      case '[column names]':
        // NB: assign/iterate rather than `push(...split)` — spreading a huge
        // token array as call arguments overflows the stack (RangeError) on a
        // crafted multi-hundred-thousand-token line. A plain loop is O(n) and
        // bounded only by memory, letting the later grid-size guard reject it.
        if (trimmed) for (const tok of trimmed.split(/\s+/)) out.columns.push(tok)
        break
      case '[comments]':
        if (trimmed) out.comments.push(trimmed)
        break
      case '[data]':
        if (trimmed) out.dataLines.push(trimmed)
        break
      case '[session data]':
        if (trimmed) out.sessionData.push(trimmed)
        break
      case '[laptiming]':
        if (trimmed) out.laptiming.push(trimmed)
        break
      default:
        break
    }
  }
  return out
}

/** Parse "File created on DD/MM/YYYY at HH:MM:SS" → wall-clock parts, or null. */
function parseCreatedParts(
  line: string | null,
): { y: number; mo: number; d: number; h: number; mi: number; s: number } | null {
  if (!line) return null
  const m = line.match(
    /File created on (\d{2})\/(\d{2})\/(\d{4}) at (\d{2}):(\d{2}):(\d{2})/i,
  )
  if (!m) return null
  const [, dd, mm, yyyy, hh, min, ss] = m
  return { y: Number(yyyy), mo: Number(mm) - 1, d: Number(dd), h: Number(hh), mi: Number(min), s: Number(ss) }
}

/**
 * Resolve the session's absolute START instant (B139 round-trip).
 *
 * The header stamp's timezone is ambiguous: Racelogic writes PC LOCAL time,
 * while our own exporter (B139) writes UTC — but in both cases the `time`
 * column is UTC time-of-day. So the instant is built from the first data row's
 * UTC time-of-day, and the header only supplies the DATE: among that
 * time-of-day on the UTC days around the header date (−1/0/+1), pick the one
 * nearest to the header read either as UTC or as local time. A correct
 * candidate is always within 12 h of one of the two readings (offsets are
 * ≤ 14 h but the header is near the session start), so this survives both
 * conventions and midnight rollovers without knowing which one was used.
 * Without a usable time column the header is read as local time (legacy).
 */
function resolveCreatedDate(
  line: string | null,
  firstTimeValue: number | null,
): Date | null {
  const p = parseCreatedParts(line)
  if (!p) return null
  const local = new Date(p.y, p.mo, p.d, p.h, p.mi, p.s)
  if (Number.isNaN(local.getTime())) return null
  const tod = firstTimeValue !== null ? decodeVboTime(firstTimeValue) : null
  if (!tod || tod.hh > 23 || tod.mm > 59 || tod.ss > 59) return local
  const asUtc = Date.UTC(p.y, p.mo, p.d, p.h, p.mi, p.s)
  let best = NaN
  let bestDist = Infinity
  for (let dayShift = -1; dayShift <= 1; dayShift++) {
    const cand = Date.UTC(p.y, p.mo, p.d + dayShift, tod.hh, tod.mm, tod.ss, tod.ms)
    const dist = Math.min(Math.abs(cand - asUtc), Math.abs(cand - local.getTime()))
    if (dist < bestDist) {
      bestDist = dist
      best = cand
    }
  }
  return Number.isFinite(best) ? new Date(best) : local
}

/**
 * Parse the `[session data]` section's `name <value>` line (B135, RaceChrono /
 * `u6can`-exported VBOs), e.g. `name LihPao Full`. Case-insensitive on the
 * `name` token; returns undefined when absent, empty, or malformed.
 */
function parseSessionName(lines: string[]): string | undefined {
  for (const line of lines) {
    const m = line.match(/^name\s+(.+)$/i)
    if (m) {
      const value = m[1].trim()
      if (value) return value
    }
  }
  return undefined
}

/**
 * Parse the `[laptiming]` section's `Start` line (B135) — the start/finish
 * line as two points, whitespace-separated numbers in the order
 * `lonA latA lonB latB` (VBO minute units, longitude positive WEST — same
 * convention as the `long` data column), with an optional `¬ <label>` tail
 * that is ignored. Other lines in the section (e.g. `Split ...` sector
 * splits) are ignored gracefully. Returns undefined when the section is
 * absent, has no `Start` line, or the line is malformed/non-finite.
 */
function parseLaptimingStartLine(
  lines: string[],
): { a: { lat: number; lon: number }; b: { lat: number; lon: number } } | undefined {
  for (const line of lines) {
    if (!/^start\b/i.test(line)) continue
    const rest = line.replace(/^start\s*/i, '')
    const tokens = rest.split(/\s+/).filter(Boolean)
    const nums: number[] = []
    for (const tok of tokens) {
      if (nums.length >= 4) break
      const v = Number(tok)
      if (!Number.isFinite(v)) break // hit the "¬ label" tail (or garbage) early
      nums.push(v)
    }
    if (nums.length < 4) continue
    const [lonA, latA, lonB, latB] = nums
    const a = { lat: latA / 60, lon: -lonA / 60 }
    const b = { lat: latB / 60, lon: -lonB / 60 }
    if (![a.lat, a.lon, b.lat, b.lon].every(Number.isFinite)) continue
    return { a, b }
  }
  return undefined
}

/**
 * Decode an already-parsed VBO `time` value (HHMMSS.sss, UTC time-of-day) into
 * its hours, minutes, seconds and milliseconds parts. Returns null for a
 * non-finite (NaN) cell.
 */
function decodeVboTime(v: number): { hh: number; mm: number; ss: number; ms: number } | null {
  if (!Number.isFinite(v)) return null
  const hh = Math.floor(v / 10000)
  const mm = Math.floor((v % 10000) / 100)
  const secs = v % 100
  const ss = Math.floor(secs)
  const ms = Math.round((secs - ss) * 1000)
  return { hh, mm, ss, ms }
}

/** Parse a `.vbo` file into a LogSession with formatId 'vbo'. */
export function parseVbo(text: string, maxTextChars: number = MAX_VBO_TEXT_CHARS): LogSession {
  if (text.length > maxTextChars) {
    throw new Error(
      `VBO: refusing a ${text.length.toLocaleString()}-character file (limit ${maxTextChars.toLocaleString()})`,
    )
  }
  const { header, units, columns, dataLines, createdLine, comments, sessionData, laptiming } =
    splitSections(text)

  if (columns.length === 0) {
    throw new Error('VBO: missing [column names] section')
  }

  const n = dataLines.length
  const ncol = columns.length

  // Refuse a pathologically large grid before allocating anything. `ncol` and
  // `n` are independent attacker inputs, so their product can blow up far faster
  // than the file size (see MAX_GRID_CELLS); guard against the OOM here.
  if (ncol * n > MAX_GRID_CELLS) {
    throw new Error(
      `VBO: refusing to allocate a ${ncol}×${n} grid ` +
        `(exceeds the ${MAX_GRID_CELLS.toLocaleString()}-cell safety limit)`,
    )
  }

  // Parse the [data] grid into one Float32Array per column.
  // Time and positions need float64: Float32 steps an afternoon HHMMSS.sss
  // value by ~16 ms and a longitude of 121° by ~0.8 m.
  const timeColIdx = columns.indexOf('time')
  let firstTimeValue: number | null = null
  const colData: Float32Array[] = columns.map((token, c) =>
    token === 'time' || token === 'lat' || token === 'long'
      ? float64Data(n)
      : newChannelData(canonicalName(header[c] ?? token), n),
  )
  for (let i = 0; i < n; i++) {
    const fields = dataLines[i].split(/\s+/)
    for (let c = 0; c < ncol; c++) {
      const v = Number(fields[c])
      colData[c][i] = Number.isFinite(v) ? v : NaN
      if (c === timeColIdx && firstTimeValue === null && Number.isFinite(v)) firstTimeValue = v
    }
  }

  const idxOf = (token: string): number => columns.indexOf(token)

  const channels: Channel[] = []
  const unitAt = (columnIndex: number): string | undefined => {
    const unit = units[columnIndex]?.trim()
    if (unit) return unit
    // B136 fallback — only reached when [channel units] gave nothing for this
    // column (absent section, short section, or a positional blank entry).
    // Never runs when `unit` above is truthy, so an explicit [channel units]
    // value always wins untouched.
    return inferUnitFromNameSuffix(columns[columnIndex])
  }
  const push = (
    name: string,
    rawName: string,
    description: string | undefined,
    data: Float32Array,
    unit?: string,
  ) => channels.push({ name, rawName, description, unit, data })

  // --- Time column → elapsed Time (ms) + GPS_UTC_hh/mm/ss/ms ---
  const timeIdx = idxOf('time')
  if (timeIdx >= 0) {
    const utcHh = new Float32Array(n)
    const utcMm = new Float32Array(n)
    const utcSs = new Float32Array(n)
    const utcMs = new Float32Array(n)
    const elapsed = new Float32Array(n)
    let t0Ms = 0
    let haveT0 = false
    const timeCol = colData[timeIdx]
    for (let i = 0; i < n; i++) {
      const parts = decodeVboTime(timeCol[i])
      if (!parts) {
        utcHh[i] = NaN
        utcMm[i] = NaN
        utcSs[i] = NaN
        utcMs[i] = NaN
        elapsed[i] = NaN
        continue
      }
      utcHh[i] = parts.hh
      utcMm[i] = parts.mm
      utcSs[i] = parts.ss
      utcMs[i] = parts.ms
      const absMs = ((parts.hh * 60 + parts.mm) * 60 + parts.ss) * 1000 + parts.ms
      if (!haveT0) {
        t0Ms = absMs
        haveT0 = true
      }
      let e = absMs - t0Ms
      if (e < 0) e += 86400_000 // wrap past midnight
      elapsed[i] = e
    }
    push('Time', 'Time', 'Elapsed time (ms)', elapsed, 'ms')
    push('GPS_UTC_hh', 'GPS_UTC_hh', 'GPS UTC hours', utcHh, 'h')
    push('GPS_UTC_mm', 'GPS_UTC_mm', 'GPS UTC minutes', utcMm, 'min')
    push('GPS_UTC_ss', 'GPS_UTC_ss', 'GPS UTC seconds', utcSs, 's')
    push('GPS_UTC_ms', 'GPS_UTC_ms', 'GPS UTC milliseconds', utcMs, 'ms')
  }

  // --- lat/long (GPS minutes) → decimal degrees ---
  const latIdx = idxOf('lat')
  const lonIdx = idxOf('long')
  if (latIdx >= 0 && lonIdx >= 0) {
    const lat = float64Data(n)
    const lon = float64Data(n)
    for (let i = 0; i < n; i++) {
      lat[i] = colData[latIdx][i] / 60 // exporter wrote lat * 60
      lon[i] = -colData[lonIdx][i] / 60 // exporter wrote lon * -60 (West positive)
    }
    push('GPS_Lat', 'GPS_Lat', 'GPS Latitude (°)', lat, '°')
    push('GPS_Lon', 'GPS_Lon', 'GPS Longitude (°)', lon, '°')
  }

  // --- velocity / heading / height / satellites ---
  const velIdx = idxOf('velocity')
  if (velIdx >= 0) push('GPS_Speed', 'GPS_Speed', 'GPS Speed (km/h)', colData[velIdx], 'km/h')
  const headIdx = idxOf('heading')
  if (headIdx >= 0) push('GPS_Course', 'GPS_Course', 'GPS Course (°)', colData[headIdx], '°')
  const heightIdx = idxOf('height')
  if (heightIdx >= 0) push('GPS_Altitude', 'GPS_Altitude', 'GPS Altitude (m)', colData[heightIdx], 'm')
  const satsIdx = idxOf('sats')
  if (satsIdx >= 0) push('Satellites', 'Satellites', 'Satellites in fix', colData[satsIdx], 'count')

  // --- Remaining (non-base) columns → telemetry channels ---
  // Names must be unique (LogSession looks channels up by name). The standard
  // channels above keep theirs; a repeated one gets `_2`, `_3`, … — e.g. our
  // own .vbo carries the source's GPS_Course next to the `heading` column.
  const baseSet = new Set<string>(BASE_TOKENS)
  const titleAt = (c: number): string => canonicalName(header[c] ?? columns[c])
  const used = new Set(channels.map((ch) => ch.name))
  const claimed = new Set([...used, ...columns.map((_, c) => titleAt(c))])
  const uniqueName = (base: string): string => {
    let name = base
    if (used.has(name)) {
      let i = 2
      while (claimed.has(`${base}_${i}`)) i++
      name = `${base}_${i}`
      claimed.add(name)
    }
    used.add(name)
    return name
  }
  for (let c = 0; c < ncol; c++) {
    const token = columns[c]
    if (baseSet.has(token)) continue
    // Prefer the [header] title (carries the original ECU name in the _ct
    // flavour), falling back to the column token.
    const rawName = header[c] ?? token
    const title = titleAt(c)
    if (title === '') continue
    const name = uniqueName(title)
    push(name, rawName, descriptionOf(rawName), colData[c], unitAt(c))
  }

  const headerInfo: Record<string, string> = {}
  let exportMetadata: ExportMetadata = {}
  for (const line of comments) {
    const m = line.match(/^([^:]+):\s*(.+)$/)
    if (m) {
      const key = m[1].trim()
      const value = m[2].trim()
      headerInfo[key] = value
      if (key === 'TLS-Metadata') exportMetadata = decodeExportMetadata(value)
    }
  }

  const meta: LogMeta = {
    formatId: 'vbo',
    createdDate: resolveCreatedDate(createdLine, firstTimeValue),
    headerInfo,
    exportMetadata,
    sessionName: parseSessionName(sessionData),
    startFinishLine: parseLaptimingStartLine(laptiming),
  }
  return new LogSession(channels, meta)
}
