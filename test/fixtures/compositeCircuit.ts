// Synthetic circular circuit for composite-seam tests: 1 Hz, one lap per
// LAP_MS, start/finish at angle 0, shaped like parseRcnx's output.
import { buildCompositeSession } from '@/domain/analysis/sessionComposite'
import type { LapLine } from '@/domain/analysis/laps'
import { LogSession } from '@/domain/model/LogSession'
import type { Channel } from '@/domain/model/types'

export const LAP_MS = 60_000
export const HOUR_MS = 3_600_000

const LAT0 = 25
const LON0 = 121
const RADIUS = 0.002
const STEP = 1 / 60

export const circuitLine: LapLine = {
  a: { lat: LAT0, lon: LON0 + RADIUS * 0.5 },
  b: { lat: LAT0, lon: LON0 + RADIUS * 1.5 },
}

function channel(name: string, data: number[]): Channel {
  return { name, rawName: name, description: undefined, data: new Float32Array(data) }
}

/** One recording driving from `fromTurns` to `toTurns` (whole numbers = the line). */
export function circuitSegment(opts: {
  fromTurns: number
  toTurns: number
  startMs: number
  lapChannel?: boolean
  /** The lap table says a lap starts on the very first row (counter 1, not 0). */
  startsOnLine?: boolean
}): LogSession {
  const turns: number[] = []
  for (let t = opts.fromTurns + STEP / 2; t < opts.toTurns; t += STEP) turns.push(t)
  const channels = [
    channel('Time', turns.map((_, i) => i * 1000)),
    channel('GPS_Lat', turns.map((t) => LAT0 + RADIUS * Math.sin(2 * Math.PI * t))),
    channel('GPS_Lon', turns.map((t) => LON0 + RADIUS * Math.cos(2 * Math.PI * t))),
  ]
  if (opts.lapChannel !== false) {
    // parseRcnx's convention: 0 until the first crossing, +1 at each one.
    const base = Math.floor(opts.fromTurns) - (opts.startsOnLine ? 1 : 0)
    channels.push(channel('IR_LapNumber', turns.map((t) => Math.floor(t) - base)))
  }
  return new LogSession(channels, {
    formatId: 'rcnx',
    createdDate: new Date(opts.startMs),
    headerInfo: {},
  })
}

/** Join segments the way FileBar's composite action does. */
export function composite(segments: LogSession[]): LogSession {
  const result = buildCompositeSession(segments)!
  return new LogSession(result.channels, { ...segments[0].meta, seamRows: result.seamRows })
}
