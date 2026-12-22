/**
 * Phase 5 — session merge, step 2: given a time offset from
 * {@link crossCorrelateOffset} (sessionAlign.ts), actually build the merged
 * channel set — base session's own channels untouched (except its stale GPS
 * position/validity channels), plus the GPS session's GPS channels resampled
 * onto the base's time axis with the offset applied.
 *
 * Kept separate from sessionAlign.ts: alignment (finding the offset) and
 * merging (applying it to produce channels) are independently useful and
 * independently testable — a caller might want to let the user nudge the
 * auto-detected offset before merging, without re-running correlation.
 */

import type { Channel } from '@/domain/model/types'
import { makeFixResolver } from '@/domain/gps/gpsFix'
import { float64Data, newChannelData } from '@/domain/model/channelData'

/** GPS-family channel names to pull from the GPS session (superset; only present ones are merged). */
export const GPS_CHANNEL_NAMES: readonly string[] = ['GPS_Lat', 'GPS_Lon', 'GPS_Speed', 'GPS_Course'] as const

/**
 * Base channels that encode position or its validity in a way
 * {@link makeFixResolver} prefers over (or reads alongside) the decimal
 * `GPS_Lat`/`GPS_Lon` written by a merge. They are dropped whenever position is
 * taken from the GPS session, otherwise a .loga base would keep winning.
 */
const BASE_POSITION_CHANNELS: ReadonlySet<string> = new Set([
  'GPS_Valid',
  'GPS_Lat_deg',
  'GPS_Lat_min',
  'GPS_Lat_mmmm',
  'GPS_Lat_NS',
  'GPS_Lon_deg',
  'GPS_Lon_min',
  'GPS_Lon_mmmm',
  'GPS_Lon_EW',
])

/** A hole in the GPS session's time axis longer than this many typical sample
 *  intervals (and longer than {@link MIN_DROPOUT_MS}) is a dropout: NMEA import
 *  omits void fixes altogether, so no NaN row marks it. */
const DROPOUT_INTERVALS = 3
const MIN_DROPOUT_MS = 1000

/** Minimal shape this module needs from a LogSession — avoids a hard dependency on the class so callers can pass a LogSession directly (structural typing) or a lighter stand-in in tests. */
export interface ChannelSource {
  readonly channels: readonly Channel[]
  get(name: string): Channel | undefined
  readonly timeChannel: Channel | undefined
}

/** Linear-interpolate `data` (indexed by parallel `timeMs`) at time `t`. NaN if `t` is outside range or the bracketing samples are NaN. */
function sampleAt(timeMs: ArrayLike<number>, data: ArrayLike<number>, t: number): number {
  const n = timeMs.length
  if (n === 0) return NaN
  if (t < timeMs[0] || t > timeMs[n - 1]) return NaN

  let lo = 0
  let hi = n - 1
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    if (timeMs[mid] < t) lo = mid + 1
    else hi = mid
  }
  const i1 = lo
  if (timeMs[i1] === t) return data[i1]
  if (i1 === 0) return NaN
  const i0 = i1 - 1
  const t0 = timeMs[i0]
  const t1 = timeMs[i1]
  const span = t1 - t0
  if (!(span > 0)) return data[i0]
  const frac = (t - t0) / span
  const v0 = data[i0]
  const v1 = data[i1]
  if (!Number.isFinite(v0) || !Number.isFinite(v1)) return NaN
  return v0 + frac * (v1 - v0)
}

/**
 * A compass heading in degrees made continuous (359, 1 becomes 359, 361), so
 * that linear interpolation follows the shorter arc. NaN rows stay NaN.
 */
function unwrapDegrees(data: ArrayLike<number>): Float64Array {
  const out = Float64Array.from(data)
  let previous = NaN
  for (let i = 0; i < out.length; i++) {
    if (!Number.isFinite(out[i])) continue
    if (Number.isFinite(previous)) out[i] -= 360 * Math.round((out[i] - previous) / 360)
    previous = out[i]
  }
  return out
}

/** Longest source-sample spacing that position may be interpolated across. */
function maxPositionSpanMs(timeMs: ArrayLike<number>): number {
  const diffs: number[] = []
  for (let i = 1; i < timeMs.length; i++) {
    const d = timeMs[i] - timeMs[i - 1]
    if (d > 0) diffs.push(d)
  }
  diffs.sort((a, b) => a - b)
  const median = diffs.length > 0 ? diffs[Math.floor(diffs.length / 2)] : 0
  return Math.max(MIN_DROPOUT_MS, median * DROPOUT_INTERVALS)
}

/**
 * The GPS session's position as decimal-degree `GPS_Lat`/`GPS_Lon` channels on
 * the base time axis, or null when it has no position at all. Fixes are read
 * through {@link makeFixResolver}, so every encoding (including a .loga source's
 * deg/min) works and every no-fix row stays NaN instead of being interpolated.
 */
function resamplePosition(
  gps: ChannelSource,
  gpsTimeMs: ArrayLike<number>,
  baseTimeMs: ArrayLike<number>,
  offsetMs: number,
): Channel[] | null {
  const resolver = makeFixResolver(gps)
  if (!resolver.hasPosition) return null

  const rows = gpsTimeMs.length
  const srcLat = new Float64Array(rows).fill(NaN)
  const srcLon = new Float64Array(rows).fill(NaN)
  for (let i = 0; i < rows; i++) {
    const fix = resolver.fixAt(i)
    if (!fix) continue
    srcLat[i] = fix.latDd
    srcLon[i] = fix.lonDd
  }

  const maxSpanMs = maxPositionSpanMs(gpsTimeMs)
  const n = baseTimeMs.length
  const lat = float64Data(n).fill(NaN)
  const lon = float64Data(n).fill(NaN)
  for (let i = 0; i < n; i++) {
    const t = baseTimeMs[i] - offsetMs
    // First source row at or after t.
    let lo = 0
    let hi = rows - 1
    while (lo < hi) {
      const mid = (lo + hi) >> 1
      if (gpsTimeMs[mid] < t) lo = mid + 1
      else hi = mid
    }
    if (gpsTimeMs[lo] !== t) {
      if (lo === 0 || !(t < gpsTimeMs[lo]) || gpsTimeMs[lo] - gpsTimeMs[lo - 1] > maxSpanMs) continue
    }
    lat[i] = sampleAt(gpsTimeMs, srcLat, t)
    lon[i] = sampleAt(gpsTimeMs, srcLon, t)
  }

  return [
    { name: 'GPS_Lat', rawName: 'GPS_Lat', description: 'GPS Latitude (°)', unit: '°', data: lat },
    { name: 'GPS_Lon', rawName: 'GPS_Lon', description: 'GPS Longitude (°)', unit: '°', data: lon },
  ]
}

export interface MergeSessionsOptions {
  /**
   * Milliseconds to ADD to the GPS session's time axis so it lines up with
   * the base session's time axis (same convention as
   * {@link crossCorrelateOffset}'s `offsetMs`).
   */
  offsetMs: number
  /** GPS channel names to pull from `gps`. Defaults to {@link GPS_CHANNEL_NAMES}. */
  gpsChannelNames?: readonly string[]
}

/**
 * Merge GPS channels from `gps` into `base`'s channel set, resampled onto
 * `base`'s own time axis.
 *
 * For each requested GPS channel name present in `gps`: at every sample of
 * `base`'s time axis, look up the corresponding instant in `gps`'s clock
 * (`baseTime - offsetMs`, inverse of the "add offsetMs to gps to match base"
 * convention) and linearly interpolate `gps`'s channel there. Samples
 * outside `gps`'s covered time range (after applying the offset) become NaN
 * — "no GPS data at this instant" — rather than extrapolated.
 *
 * Position is handled as one unit: when `GPS_Lat`/`GPS_Lon` are requested and
 * `gps` has a position in any encoding, the merged set carries decimal
 * `GPS_Lat`/`GPS_Lon` from `gps` (NaN wherever it has no fix) and drops the
 * base's deg/min and validity channels.
 *
 * `base`'s other channels are returned unchanged (same array references, not
 * copied) — this function never mutates or resamples the base session's data.
 *
 * Returns null when `base` has no time axis or fewer than 1 sample, or
 * `gps` has no time axis (nothing to align against).
 */
export function mergeSessions(base: ChannelSource, gps: ChannelSource, opts: MergeSessionsOptions): Channel[] | null {
  const baseTime = base.timeChannel
  const gpsTime = gps.timeChannel
  if (!baseTime || baseTime.data.length === 0) return null
  if (!gpsTime || gpsTime.data.length === 0) return null

  const { offsetMs, gpsChannelNames = GPS_CHANNEL_NAMES } = opts
  const baseTimeData = baseTime.data
  const gpsTimeData = gpsTime.data
  const n = baseTimeData.length

  const wantsPosition = gpsChannelNames.includes('GPS_Lat') || gpsChannelNames.includes('GPS_Lon')
  const position = wantsPosition ? resamplePosition(gps, gpsTimeData, baseTimeData, offsetMs) : null

  const merged: Channel[] = position
    ? base.channels.filter((c) => !BASE_POSITION_CHANNELS.has(c.name))
    : [...base.channels]

  /** Replace the same-named channel if there is one (e.g. a broken/partial GPS
   *  channel in the base), otherwise append. */
  const put = (channel: Channel): void => {
    const idx = merged.findIndex((c) => c.name === channel.name)
    if (idx >= 0) merged[idx] = channel
    else merged.push(channel)
  }

  position?.forEach(put)

  for (const name of gpsChannelNames) {
    if (position && (name === 'GPS_Lat' || name === 'GPS_Lon')) continue
    const source = gps.get(name)
    if (!source) continue

    const isHeading = name === 'GPS_Course'
    const sourceData = isHeading ? unwrapDegrees(source.data) : source.data
    const out = newChannelData(name, n)
    for (let i = 0; i < n; i++) {
      const gpsInstant = baseTimeData[i] - offsetMs
      const value = sampleAt(gpsTimeData, sourceData, gpsInstant)
      if (!isHeading) {
        out[i] = value
        continue
      }
      out[i] = ((value % 360) + 360) % 360
      // Just under 360 rounds up to it in float32.
      if (out[i] >= 360) out[i] = 0
    }

    put({
      name,
      rawName: source.rawName,
      description: source.description,
      unit: source.unit,
      data: out,
    })
  }

  return merged
}
