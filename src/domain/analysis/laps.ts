import type { GpsTrack } from '@/domain/analysis/gpsTrack'
import type { LogSession } from '@/domain/model/LogSession'
import type { Lap } from '@/domain/model/Lap'
import { toRadians } from '@/domain/export/rc3Nmea/geo'

/** A start/finish line as two geographic endpoints (lat/lon decimal degrees). */
export interface LapLine {
  a: { lat: number; lon: number }
  b: { lat: number; lon: number }
}

export interface DetectLapsOptions {
  /** Ignore crossings closer together than this (debounce), default 5000 ms. */
  minLapMs?: number
  /** If set, only count crossings in one direction (sign of the 2D cross
   *  product of the line direction and the track-segment direction). Default:
   *  count crossings in whichever direction is most common (auto), so the line
   *  orientation the user draws doesn't matter. */
  direction?: 1 | -1
}

/** A raw start/finish crossing: boundary sample index, time and direction sign. */
interface Crossing {
  /** Sample index of the second point of the crossing segment (lap boundary). */
  idx: number
  /** Interpolated crossing time (float, NOT necessarily on the row grid), in the
   *  same units as the caller's time axis. `idx` stays the integer row used for
   *  lap sample ranges. */
  t: number
  /** Sign of the 2D cross product (line direction x track-segment direction). */
  sign: number
}

/** A 2D planar point in metres, local to the lap line's midpoint. */
export interface PlanarPoint {
  x: number
  y: number
}

/**
 * Project a lat/lon to a local planar frame centred on (lat0, lon0). Longitude
 * is scaled by cos(lat0) so x and y share the same (degree) scale; the absolute
 * unit is irrelevant because every intersection test below is sign-based.
 *
 * Exported so other modules that need the SAME planar-projection + crossing
 * test (e.g. sector-gate validity) reuse this exact geometry rather than
 * re-deriving a subtly different one.
 */
export function project(
  lat: number,
  lon: number,
  lat0: number,
  lon0: number,
  cosLat0: number,
): PlanarPoint {
  return { x: (lon - lon0) * cosLat0, y: lat - lat0 }
}

/** 2D cross product of (b - a) x (c - a); its sign gives the orientation. */
function cross(a: PlanarPoint, b: PlanarPoint, c: PlanarPoint): number {
  return (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x)
}

/**
 * True if segment p1-p2 properly straddles segment q1-q2 (standard
 * orientation test). Collinear/endpoint-touch cases are treated as non-crossing
 * to avoid double-counting a track grazing the line.
 */
export function segmentsIntersect(
  p1: PlanarPoint,
  p2: PlanarPoint,
  q1: PlanarPoint,
  q2: PlanarPoint,
): boolean {
  const d1 = cross(q1, q2, p1)
  const d2 = cross(q1, q2, p2)
  const d3 = cross(p1, p2, q1)
  const d4 = cross(p1, p2, q2)
  return ((d1 > 0 && d2 < 0) || (d1 < 0 && d2 > 0)) && ((d3 > 0 && d4 < 0) || (d3 < 0 && d4 > 0))
}

/**
 * A gate line pre-projected into its own local planar frame (centred on the
 * gate's own midpoint) — the precompute every gate-walking consumer
 * (sector validity, sector timing, gate ordering) needs once per gate before
 * walking a lap's fixes against it.
 */
export interface PlanarGate {
  lat0: number
  lon0: number
  cosLat0: number
  a: PlanarPoint
  b: PlanarPoint
}

/**
 * Project a gate line into its own local planar frame. Exported so every
 * module that walks a lap testing sequential gate crossings (sector validity,
 * sector timing, gate ordering) precomputes gates identically instead of each
 * re-deriving the same per-gate midpoint frame.
 */
export function planarGate(g: LapLine): PlanarGate {
  const lat0 = (g.a.lat + g.b.lat) / 2
  const lon0 = (g.a.lon + g.b.lon) / 2
  const cosLat0 = Math.cos(toRadians(lat0))
  return {
    lat0,
    lon0,
    cosLat0,
    a: project(g.a.lat, g.a.lon, lat0, lon0, cosLat0),
    b: project(g.b.lat, g.b.lon, lat0, lon0, cosLat0),
  }
}

/**
 * Time at which the segment p1 (seen at t1) -> p2 (seen at t2) meets the gate's
 * line, linear in the two signed distances to that line. The ONE interpolation
 * behind lap boundaries and sector boundaries. Both times are the FIRST row of
 * the respective GPS fix (B138). A segment that does not approach the line
 * (including the zero-length one of a fix exactly on it) gives `t2`.
 */
export function gateCrossingTimeMs(
  p1: PlanarPoint,
  p2: PlanarPoint,
  gate: Pick<PlanarGate, 'a' | 'b'>,
  t1: number,
  t2: number,
): number {
  const d1 = cross(gate.a, gate.b, p1)
  const d2 = cross(gate.a, gate.b, p2)
  if (d1 === d2) return t2
  const f = Math.min(1, Math.max(0, d1 / (d1 - d2)))
  return t1 + f * (t2 - t1)
}

/** A single segment straddling the CURRENTLY-expected gate, passed to {@link walkLapGates}'s callback. */
export interface GateCrossing {
  /** Index into `gates` (and the pointer position) of the gate just crossed. */
  gateIdx: number
  /** Planar projection of the track segment's start point (sample `prevIdx`).
   *  For an exact sampled-point crossing, p1 === p2 and prevIdx === idx. */
  p1: PlanarPoint
  /** Planar projection of the track segment's end point (sample `idx`). */
  p2: PlanarPoint
  /** Sample index of the segment's start point: the first row of that GPS fix
   *  (GPS is held across faster ECU rows). */
  prevIdx: number
  /** Sample index of the segment's end point (the boundary sample). */
  idx: number
}

/** True when `point` lies strictly inside a gate segment. Collinearity alone
 * is not enough: touching either gate endpoint remains a non-crossing, just
 * like {@link segmentsIntersect}'s proper-straddle rule. */
function pointInsideGate(point: PlanarPoint, gate: PlanarGate): boolean {
  if (cross(gate.a, gate.b, point) !== 0) return false
  const abX = gate.b.x - gate.a.x
  const abY = gate.b.y - gate.a.y
  const apX = point.x - gate.a.x
  const apY = point.y - gate.a.y
  const along = apX * abX + apY * abY
  const lengthSq = abX * abX + abY * abY
  return along > 0 && along < lengthSq
}

/** Detect a real crossing whose middle GPS sample lands exactly on the gate.
 * The samples on either side must be strictly opposite, so approaching and
 * leaving on the same side is only a touch and remains rejected. */
function crossesThroughSample(
  before: PlanarPoint,
  middle: PlanarPoint,
  after: PlanarPoint,
  gate: PlanarGate,
): boolean {
  if (!pointInsideGate(middle, gate)) return false
  const beforeSide = cross(gate.a, gate.b, before)
  const afterSide = cross(gate.a, gate.b, after)
  return (beforeSide > 0 && afterSide < 0) || (beforeSide < 0 && afterSide > 0)
}

/** True when row `i` only repeats the fix first seen at row `prev` (-1 = none). */
function isHeldFix(track: GpsTrack, prev: number, i: number): boolean {
  return prev >= 0 && track.lat[i] === track.lat[prev] && track.lon[i] === track.lon[prev]
}

/** The first row of the fix shown at row `i`, not looking back past a seam. */
function firstRowOfFix(track: GpsTrack, i: number): number {
  const seam = track.seamRows?.filter((row) => row <= i).pop() ?? 0
  let first = i
  for (let j = i - 1; j >= seam; j--) {
    if (!track.valid[j]) continue
    if (!isHeldFix(track, i, j)) break
    first = j
  }
  return first
}

/**
 * Walk a lap's consecutive distinct GPS fixes once (rows that merely HOLD the
 * previous fix are skipped), testing each track segment
 * against a single sequential pointer into `gates` (starting at gate 0):
 * a segment crossing the CURRENTLY-expected gate advances the pointer and
 * invokes `onCrossing`; crossings of any other gate are ignored. This is the
 * shared "walk lap, find gate crossing" primitive behind sector validity,
 * sector timing, and gate ordering — same algorithm each callsite needs, only
 * what they DO with a crossing (mark invalid, interpolate a time, interpolate
 * a distance) differs. A fix exactly inside the gate also counts when its
 * adjacent valid fixes are on opposite sides; the three-point check rejects
 * same-side grazes and gate-endpoint touches, and reports the crossing once.
 *
 * Returns the number of gates actually crossed (== `gates.length` iff every
 * gate was crossed in order before the lap's last sample).
 */
export function walkLapGates(
  track: GpsTrack,
  lap: Pick<Lap, 'startIdx' | 'endIdx'>,
  gates: readonly PlanarGate[],
  onCrossing: (crossing: GateCrossing) => void,
): number {
  const { lat, lon, valid } = track
  const start = Math.max(0, lap.startIdx)
  const end = Math.min(track.valid.length - 1, lap.endIdx)

  let gatePtr = 0
  // First rows of the last two DISTINCT fixes: a held row repeats a fix, so
  // counting it would hide a fix lying on the gate from the three-point check.
  let before = -1
  let prev = -1
  for (let i = start; i <= end && gatePtr < gates.length; i++) {
    if (!valid[i] || isHeldFix(track, prev, i)) continue
    let crossedAtSample = false

    // A GPS fix can land exactly on the gate line. The two adjacent segments
    // then only TOUCH the gate at their endpoint, so the strict pairwise test
    // below rejects both. Looking at the valid fix on each side distinguishes
    // a true pass-through from a same-side graze without double-counting it.
    if (before >= 0 && prev >= 0) {
      const g = gates[gatePtr]
      const pBefore = project(lat[before], lon[before], g.lat0, g.lon0, g.cosLat0)
      const pMiddle = project(lat[prev], lon[prev], g.lat0, g.lon0, g.cosLat0)
      const pAfter = project(lat[i], lon[i], g.lat0, g.lon0, g.cosLat0)
      if (crossesThroughSample(pBefore, pMiddle, pAfter, g)) {
        // A zero-length crossing pins timing and distance to the exact logged
        // sample instead of interpolating across its two neighbours.
        onCrossing({ gateIdx: gatePtr, p1: pMiddle, p2: pMiddle, prevIdx: prev, idx: prev })
        gatePtr++
        crossedAtSample = true
      }
    }

    if (!crossedAtSample && prev >= 0 && gatePtr < gates.length) {
      const g = gates[gatePtr]
      const p1 = project(lat[prev], lon[prev], g.lat0, g.lon0, g.cosLat0)
      const p2 = project(lat[i], lon[i], g.lat0, g.lon0, g.cosLat0)
      if (segmentsIntersect(p1, p2, g.a, g.b)) {
        onCrossing({ gateIdx: gatePtr, p1, p2, prevIdx: prev, idx: i })
        gatePtr++
      }
    }
    before = prev
    // A channel-detected lap can start part-way through a held fix.
    prev = prev < 0 ? firstRowOfFix(track, i) : i
  }

  return gatePtr
}

/** True when the sample range runs across a composite segment seam: it starts
 *  before a seam row and ends on or after it. A range that STARTS on the seam
 *  row lies wholly inside the later segment and does not count. */
export function spansSeam(
  range: { startIdx: number; endIdx: number },
  seamRows: readonly number[] | undefined,
): boolean {
  return seamRows?.some((row) => range.startIdx < row && row <= range.endIdx) ?? false
}

/**
 * F4: the one place where "connector" intervals of a composite record are
 * discarded, shared by every detector so all consumers agree. The survivors
 * are renumbered so `index` stays the 0-based ordinal (every per-lap state is
 * keyed by it). Without seams the input is returned untouched.
 */
export function dropSeamLaps(laps: Lap[], seamRows: readonly number[] | undefined): Lap[] {
  if (!seamRows?.length) return laps
  return laps.filter((lap) => !spansSeam(lap, seamRows)).map((lap, index) => ({ ...lap, index }))
}

/**
 * The "no start/finish line" summary spans: the whole recording as one, or one
 * per segment for a composite record (so the gap is never counted as time).
 */
export function recordingSpans(timeMs: Float64Array, seamRows?: readonly number[]): Lap[] {
  const starts = [0, ...(seamRows ?? [])]
  return starts.flatMap((startIdx, index) => {
    const endIdx = (starts[index + 1] ?? timeMs.length) - 1
    if (endIdx < startIdx) return []
    return [{ index, startIdx, endIdx, lapTimeMs: timeMs[endIdx] - timeMs[startIdx] }]
  })
}

/**
 * Build laps between consecutive crossings. N crossings -> N-1 laps. The span
 * is [crossing[i].idx, crossing[i+1].idx); the out-lap before the first
 * crossing and the in-lap after the last are not laps.
 */
function lapsFromCrossings(crossings: Crossing[]): Lap[] {
  if (crossings.length < 2) return []
  const laps: Lap[] = []
  for (let i = 0; i < crossings.length - 1; i++) {
    const start = crossings[i]
    const end = crossings[i + 1]
    laps.push({
      index: i,
      startIdx: start.idx,
      endIdx: end.idx,
      lapTimeMs: end.t - start.t,
      startTimeMs: start.t,
      endTimeMs: end.t,
    })
  }
  return laps
}

/**
 * Every raw start/finish crossing (all directions, no debounce) with its
 * interpolated time. Shared by {@link detectLapsByLine} and the ECU-mode
 * refinement in {@link detectLapsByChannel}.
 */
function collectLineCrossings(
  track: GpsTrack,
  timeMs: Float64Array,
  line: LapLine,
): Crossing[] {
  const { lat, lon, valid } = track
  const n = lat.length

  // Guard: need at least two valid fixes to form a segment.
  let validCount = 0
  for (let i = 0; i < n; i++) if (valid[i]) validCount++
  if (validCount < 2) return []

  // Local planar frame centred on the line's midpoint.
  const lat0 = (line.a.lat + line.b.lat) / 2
  const lon0 = (line.a.lon + line.b.lon) / 2
  const cosLat0 = Math.cos(toRadians(lat0))
  const qa = project(line.a.lat, line.a.lon, lat0, lon0, cosLat0)
  const qb = project(line.b.lat, line.b.lon, lat0, lon0, cosLat0)

  // Collect raw crossings over consecutive valid fixes.
  const raw: Crossing[] = []
  const gate: PlanarGate = { a: qa, b: qb, lat0, lon0, cosLat0 }
  const lineDx = qb.x - qa.x
  const lineDy = qb.y - qa.y
  // First rows of the last two DISTINCT fixes. GPS (~10 Hz) is HELD across
  // several faster ECU rows, so a new fix only shows up at its first row; the
  // true crossing lies between the first rows of the two fixes, not at the row
  // where we happen to notice it (B138).
  let before = -1
  let prev = -1
  const seamRows = track.seamRows ?? []
  let nextSeam = 0
  for (let i = 0; i < n; i++) {
    // F4: fixes on the two sides of a composite seam are not one path — forget
    // the previous segment so no crossing is invented across the gap.
    while (nextSeam < seamRows.length && i >= seamRows[nextSeam]) {
      before = prev = -1
      nextSeam++
    }
    if (!valid[i] || isHeldFix(track, prev, i)) continue
    if (prev >= 0) {
      const p1 = project(lat[prev], lon[prev], lat0, lon0, cosLat0)
      const p2 = project(lat[i], lon[i], lat0, lon0, cosLat0)
      let rescued = false
      // A fix exactly on the line only TOUCHES both adjacent segments at an
      // endpoint, so the strict test rejects both. Mirror walkLapGates: when
      // the fixes on either side are strictly opposite, count one crossing AT
      // the on-line fix (idx = prev). Same-side grazes stay rejected, and a
      // proper straddle can never involve an on-line endpoint, so the strict
      // test below cannot double-count it.
      if (before >= 0) {
        const p0 = project(lat[before], lon[before], lat0, lon0, cosLat0)
        if (crossesThroughSample(p0, p1, p2, gate)) {
          const s = lineDx * (p2.y - p0.y) - lineDy * (p2.x - p0.x)
          raw.push({ idx: prev, t: timeMs[prev], sign: Math.sign(s) })
          rescued = true
        }
      }
      if (!rescued && segmentsIntersect(p1, p2, qa, qb)) {
        // Direction sign: orientation of the line direction (a->b) relative to
        // the track segment direction (p1->p2), via cross of the two vectors.
        const segDx = p2.x - p1.x
        const segDy = p2.y - p1.y
        const s = lineDx * segDy - lineDy * segDx
        const t = gateCrossingTimeMs(p1, p2, gate, timeMs[prev], timeMs[i])
        raw.push({ idx: i, t, sign: Math.sign(s) })
      }
    }
    before = prev
    prev = i
  }

  return raw
}

/**
 * Detect laps by counting where the GPS track crosses the start/finish line.
 * Walks consecutive VALID fixes; for each adjacent pair (p_i -> p_{i+1}) tests
 * 2D segment intersection against the line a-b (treat lat/lon as planar with a
 * cos(lat) longitude scale around the line's mean latitude — fine at track
 * scale). A crossing marks a lap boundary at sample i+1. Apply the direction
 * filter and minLapMs debounce. Returns laps BETWEEN consecutive crossings
 * (N crossings -> N-1 laps); the partial out-lap before the first crossing and
 * in-lap after the last are NOT laps. On a composite record
 * (`track.seamRows`) no crossing or lap spans a segment seam.
 *
 * `timeMs` is the per-sample time axis. Its units and `minLapMs` must match;
 * the default minLapMs (5000) assumes milliseconds.
 */
export function detectLapsByLine(
  track: GpsTrack,
  timeMs: Float64Array,
  line: LapLine,
  opts: DetectLapsOptions = {},
): Lap[] {
  const minLapMs = opts.minLapMs ?? 5000
  const raw = collectLineCrossings(track, timeMs, line)
  if (raw.length < 2) return []

  // Direction filter: explicit, or auto (majority sign).
  let wanted: number
  if (opts.direction !== undefined) {
    wanted = opts.direction
  } else {
    let pos = 0
    let neg = 0
    for (const c of raw) {
      if (c.sign > 0) pos++
      else if (c.sign < 0) neg++
    }
    wanted = neg > pos ? -1 : 1
  }
  const directed = raw.filter((c) => c.sign === wanted)

  // Debounce AFTER direction filtering: drop crossings within minLapMs of the
  // previously kept one, keeping the earliest of a cluster.
  const kept: Crossing[] = []
  for (const c of directed) {
    const last = kept[kept.length - 1]
    // Never debounce across a seam (the two recordings' clocks may overlap).
    if (
      !last ||
      spansSeam({ startIdx: last.idx, endIdx: c.idx }, track.seamRows) ||
      c.t - last.t >= minLapMs
    ) {
      kept.push(c)
    }
  }

  return dropSeamLaps(lapsFromCrossings(kept), track.seamRows)
}

/**
 * Detect laps from the ECU's own lap channel when present. Uses IR_LapNumber
 * (a lap counter that increments) to find boundaries; a boundary is the first
 * logged sample after its value changes. Lap duration comes from the time axis
 * between those boundaries to stay consistent with the line method.
 *
 * Without `track`, the boundary is limited by the source Time sampling interval
 * (commonly 31.25 ms). With `track` (B138) each boundary time is refined to the
 * interpolated GPS crossing of a line inferred from the counter steps (see
 * `refinedBoundaryTimes`); `startIdx`/`endIdx` are unchanged. Do not mix the
 * undocumented IR_LapTime counter here: its clock and reset semantics are not
 * verified.
 * Returns [] if there is no IR_LapNumber channel or fewer than two boundaries.
 * Intervals spanning a composite seam (`meta.seamRows`) are dropped.
 *
 * `timeMs` is the per-sample time axis; its units determine lapTimeMs units.
 */
export function detectLapsByChannel(
  session: LogSession,
  timeMs: Float64Array,
  track?: GpsTrack,
): Lap[] {
  const boundaries = lapChannelBoundaries(session)
  if (boundaries.length < 2) return []
  const times = refinedBoundaryTimes(session, timeMs, boundaries, track)

  const laps: Lap[] = []
  for (let i = 0; i < boundaries.length - 1; i++) {
    const startIdx = boundaries[i]
    const endIdx = boundaries[i + 1]
    laps.push({
      index: i,
      startIdx,
      endIdx,
      lapTimeMs: times[i + 1] - times[i],
      startTimeMs: times[i],
      endTimeMs: times[i + 1],
    })
  }
  return dropSeamLaps(laps, session.meta.seamRows)
}

/** Search window (ms) around an ECU counter step for the matching GPS crossing. */
const ECU_REFINE_WINDOW_MS = 600

/**
 * B138: boundary times for ECU mode. Default is the un-interpolated row time of
 * the counter step. When a GPS track is supplied and a line can be inferred
 * from the counter transitions, each boundary is replaced by the interpolated
 * GPS line-crossing time found within {@link ECU_REFINE_WINDOW_MS} of the step
 * (same interpolation as {@link detectLapsByLine}); boundaries with no such
 * crossing keep the row time. `idx` ranges are never changed.
 */
function refinedBoundaryTimes(
  session: LogSession,
  timeMs: Float64Array,
  boundaries: number[],
  track: GpsTrack | undefined,
): number[] {
  const times = boundaries.map((b) => timeMs[b])
  if (!track) return times
  const line = inferLapLineFromChannel(session, track)
  if (!line) return times
  const crossings = collectLineCrossings(track, timeMs, line)
  if (crossings.length === 0) return times
  let pos = 0
  let neg = 0
  for (const c of crossings) {
    if (c.sign > 0) pos++
    else if (c.sign < 0) neg++
  }
  const wanted = neg > pos ? -1 : 1
  const dirCrossings = crossings.filter((c) => c.sign === wanted)
  for (let k = 0; k < boundaries.length; k++) {
    let best = -1
    let bestDist = ECU_REFINE_WINDOW_MS
    for (const c of dirCrossings) {
      const dist = Math.abs(c.t - times[k])
      if (dist <= bestDist) {
        bestDist = dist
        best = c.t
      }
    }
    if (best >= 0) times[k] = best
  }
  return times
}

/** Sample indices where the ECU lap counter increases. */
export function lapChannelBoundaries(session: LogSession): number[] {
  const lapCh = session.get('IR_LapNumber')
  if (!lapCh) return []
  const boundaries: number[] = []
  let prevLap = NaN
  for (let i = 0; i < lapCh.data.length; i++) {
    const v = lapCh.data[i]
    if (!Number.isFinite(v)) continue
    if (!Number.isNaN(prevLap) && v > prevLap) boundaries.push(i)
    if (Number.isNaN(prevLap) || v !== prevLap) prevLap = v
  }

  return boundaries
}

/**
 * Infer a start/finish line from the ECU lap-counter transition positions.
 * Multiple transitions are averaged to reduce GPS jitter; their local travel
 * vectors are averaged and the returned line is perpendicular to that motion.
 */
export function inferLapLineFromChannel(
  session: LogSession,
  track: GpsTrack,
  halfWidthM = 15,
): LapLine | null {
  const boundaries = lapChannelBoundaries(session)
  if (boundaries.length === 0) return null
  const points: Array<{ idx: number; lat: number; lon: number; hx: number; hy: number }> = []
  const seamRows = session.meta.seamRows ?? []
  for (const boundary of boundaries) {
    // F4: the heading must come from fixes of the boundary's own segment.
    const lo = seamRows.filter((row) => row <= boundary).pop() ?? 0
    const hi = seamRows.find((row) => row > boundary) ?? track.valid.length
    let idx = boundary
    while (idx < hi && !track.valid[idx]) idx++
    if (idx >= hi) continue
    let before = idx - 1
    while (before >= lo && (!track.valid[before] || (track.lat[before] === track.lat[idx] && track.lon[before] === track.lon[idx]))) before--
    let after = idx + 1
    while (after < hi && (!track.valid[after] || (track.lat[after] === track.lat[idx] && track.lon[after] === track.lon[idx]))) after++
    if (before < lo || after >= hi) continue
    const cosLat = Math.cos(toRadians(track.lat[idx])) || 1
    const hx = (track.lon[after] - track.lon[before]) * cosLat
    const hy = track.lat[after] - track.lat[before]
    const len = Math.hypot(hx, hy)
    if (len > 0) points.push({ idx, lat: track.lat[idx], lon: track.lon[idx], hx: hx / len, hy: hy / len })
  }
  if (points.length === 0) return null
  const lat = points.reduce((sum, point) => sum + point.lat, 0) / points.length
  const lon = points.reduce((sum, point) => sum + point.lon, 0) / points.length
  const hx = points.reduce((sum, point) => sum + point.hx, 0)
  const hy = points.reduce((sum, point) => sum + point.hy, 0)
  const headingLength = Math.hypot(hx, hy)
  if (headingLength === 0) return null
  const east = -hy / headingLength
  const north = hx / headingLength
  const earthR = 6371000
  const dLat = (north * halfWidthM / earthR) * (180 / Math.PI)
  const dLon = (east * halfWidthM / (earthR * (Math.cos(toRadians(lat)) || 1))) * (180 / Math.PI)
  return { a: { lat: lat + dLat, lon: lon + dLon }, b: { lat: lat - dLat, lon: lon - dLon } }
}
