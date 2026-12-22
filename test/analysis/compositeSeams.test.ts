// F4 — a composite record joins recordings end to end; nothing may be timed
// across a seam. Every case goes buildCompositeSession -> real detector.
import { describe, it, expect } from 'vitest'
import {
  detectLapsByChannel,
  detectLapsByLine,
  dropSeamLaps,
  inferLapLineFromChannel,
  recordingSpans,
  spansSeam,
  type LapLine,
} from '@/domain/analysis/laps'
import { extractGpsTrack } from '@/domain/analysis/gpsTrack'
import { cumulativeDistanceM } from '@/domain/analysis/distance'
import { LogSession } from '@/domain/model/LogSession'
import type { Lap } from '@/domain/model/Lap'
import { circuitLine, circuitSegment, composite, HOUR_MS, LAP_MS } from '../fixtures/compositeCircuit'

function detectBoth(session: LogSession): { line: Lap[]; ecu: Lap[] } {
  const track = extractGpsTrack(session)
  const timeMs = Float64Array.from(session.timeChannel!.data)
  return {
    line: detectLapsByLine(track, timeMs, circuitLine),
    ecu: detectLapsByChannel(session, timeMs, track),
  }
}

/** Every lap lasts one circuit (i.e. none contains the gap) and is numbered 0..n-1. */
function expectRealLaps(laps: Lap[], count: number, seamRows: readonly number[]): void {
  expect(laps).toHaveLength(count)
  expect(laps.map((l) => l.index)).toEqual([...Array(count).keys()])
  for (const lap of laps) {
    expect(Math.abs(lap.lapTimeMs - LAP_MS)).toBeLessThan(500)
    expect(spansSeam(lap, seamRows)).toBe(false)
  }
}

describe('composite seams in lap detection', () => {
  it('keeps the real laps on both sides of a lunch break and drops the connector (line and ECU)', () => {
    const morning = circuitSegment({ fromTurns: -0.25, toTurns: 2.25, startMs: 0 })
    const afternoon = circuitSegment({ fromTurns: -0.25, toTurns: 3.25, startMs: HOUR_MS })
    const session = composite([morning, afternoon])
    expect(session.meta.seamRows).toEqual([morning.rowCount])

    const { line, ecu } = detectBoth(session)
    expectRealLaps(line, 5, session.meta.seamRows!)
    expectRealLaps(ecu, 5, session.meta.seamRows!)
  })

  it('handles three segments, including a middle one without lap data', () => {
    const a = circuitSegment({ fromTurns: -0.25, toTurns: 1.25, startMs: 0 })
    const b = circuitSegment({ fromTurns: -0.25, toTurns: 1.25, startMs: HOUR_MS, lapChannel: false })
    const c = circuitSegment({ fromTurns: -0.25, toTurns: 1.25, startMs: 2 * HOUR_MS })
    const session = composite([a, b, c])
    expect(session.meta.seamRows).toHaveLength(2)

    const { line, ecu } = detectBoth(session)
    expectRealLaps(line, 3, session.meta.seamRows!)
    expectRealLaps(ecu, 2, session.meta.seamRows!)
  })

  it('invents no start/finish crossing when the two sides of a seam straddle the line', () => {
    // Morning stops just before the line, afternoon starts just past it: the
    // two fixes around the seam sit on opposite sides.
    const a = circuitSegment({ fromTurns: -0.25, toTurns: 1.95, startMs: 0 })
    const b = circuitSegment({ fromTurns: 0.05, toTurns: 2.25, startMs: HOUR_MS })
    const session = composite([a, b])
    expect(session.meta.seamRows).toHaveLength(1)

    const { line, ecu } = detectBoth(session)
    expectRealLaps(line, 2, session.meta.seamRows!)
    expectRealLaps(ecu, 2, session.meta.seamRows!)
  })

  it('keeps a lap that STARTS on the seam row', () => {
    // The second segment's lap table starts a lap on its very first row.
    const a = circuitSegment({ fromTurns: -0.25, toTurns: 1.25, startMs: 0 })
    const b = circuitSegment({ fromTurns: 0.001, toTurns: 1.25, startMs: HOUR_MS, startsOnLine: true })
    const session = composite([a, b])
    const seam = session.meta.seamRows![0]

    const { ecu } = detectBoth(session)
    expectRealLaps(ecu, 2, session.meta.seamRows!)
    expect(ecu[1].startIdx).toBe(seam)
  })

  it('does not debounce one segment against the other when their clocks overlap', () => {
    const a = circuitSegment({ fromTurns: -0.25, toTurns: 2.25, startMs: 0 })
    // First crossing of b lands 2 s after the last crossing of a.
    const b = circuitSegment({ fromTurns: -0.25, toTurns: 2.25, startMs: 2 * LAP_MS + 2000 })
    const session = composite([a, b])
    expect(session.meta.seamRows).toHaveLength(1)

    expectRealLaps(detectBoth(session).line, 4, session.meta.seamRows!)
  })

  it('infers the start/finish line without taking a heading across a seam', () => {
    const a = circuitSegment({ fromTurns: -0.25, toTurns: 0.5, startMs: 0 })
    const b = circuitSegment({ fromTurns: 0.001, toTurns: 1.25, startMs: HOUR_MS, startsOnLine: true })
    const session = composite([a, b])
    const track = extractGpsTrack(session)

    const line: LapLine = inferLapLineFromChannel(session, track)!
    // Both genuine transitions are at angle 0, where the line runs radially
    // (east-west here): its two ends share one latitude.
    expect(Math.abs(line.a.lat - line.b.lat)).toBeLessThan(Math.abs(line.a.lon - line.b.lon) / 10)
  })

  it('leaves an ordinary session alone', () => {
    const plain = circuitSegment({ fromTurns: -0.25, toTurns: 2.25, startMs: 0 })
    const track = extractGpsTrack(plain)
    expect(plain.meta.seamRows).toBeUndefined()
    expect('seamRows' in track).toBe(false)
    const { line, ecu } = detectBoth(plain)
    expectRealLaps(line, 2, [])
    expectRealLaps(ecu, 2, [])
    expect(dropSeamLaps(line, undefined)).toBe(line)
  })

  it('splits the no-line summary per segment instead of timing the gap', () => {
    const timeMs = Float64Array.from([0, 1000, 2000, 500_000, 503_000])
    expect(recordingSpans(timeMs)).toEqual([{ index: 0, startIdx: 0, endIdx: 4, lapTimeMs: 503_000 }])
    expect(recordingSpans(timeMs, [3])).toEqual([
      { index: 0, startIdx: 0, endIdx: 2, lapTimeMs: 2000 },
      { index: 1, startIdx: 3, endIdx: 4, lapTimeMs: 3000 },
    ])
    expect(recordingSpans(new Float64Array(0))).toEqual([])
  })
})

describe('cumulative distance across composite seams', () => {
  it('does not add the jump between two segments', () => {
    const lat = Float64Array.from([0, 0, 0, 0])
    const lon = Float64Array.from([0, 0.001, 5, 5.001])
    const valid = new Uint8Array(4).fill(1)
    const dist = cumulativeDistanceM(lat, lon, valid, [2])
    const step = dist[1]
    expect(step).toBeGreaterThan(0)
    expect(dist[2]).toBe(step)
    expect(dist[3]).toBeCloseTo(2 * step, 6)
  })
})
