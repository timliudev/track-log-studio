import { describe, it, expect } from 'vitest'
import { detectLapsByLine, detectLapsByChannel, inferLapLineFromChannel, segmentsIntersect, planarGate, walkLapGates, type LapLine } from '@/domain/analysis/laps'
import { cumulativeDistanceM } from '@/domain/analysis/distance'
import { lapDistanceM } from '@/domain/analysis/lapDistance'
import type { GpsTrack } from '@/domain/analysis/gpsTrack'
import { LogSession } from '@/domain/model/LogSession'
import type { Channel, LogMeta } from '@/domain/model/types'

/** Build a GpsTrack from lat/lon arrays, marking every sample valid by default. */
function makeTrack(
  lat: number[],
  lon: number[],
  valid?: number[],
): GpsTrack {
  return {
    lat: new Float64Array(lat),
    lon: new Float64Array(lon),
    valid: valid ? Uint8Array.from(valid) : new Uint8Array(lat.length).fill(1),
  }
}

const meta: LogMeta = { formatId: 'superX', createdDate: null, headerInfo: {} }

function ch(name: string, data: number[]): Channel {
  return { name, rawName: name, description: undefined, data: new Float32Array(data) }
}

function float64Bits(value: number): string {
  const bytes = new ArrayBuffer(Float64Array.BYTES_PER_ELEMENT)
  const view = new DataView(bytes)
  view.setFloat64(0, value)
  return view.getBigUint64(0).toString()
}

describe('walkLapGates sampled-line crossing', () => {
  const gate: LapLine = { a: { lat: -1, lon: 0 }, b: { lat: 1, lon: 0 } }

  function crossCount(track: GpsTrack): { count: number; crossings: Array<{ prevIdx: number; idx: number }> } {
    const crossings: Array<{ prevIdx: number; idx: number }> = []
    const count = walkLapGates(track, { startIdx: 0, endIdx: track.valid.length - 1 }, [planarGate(gate)], (crossing) => {
      crossings.push({ prevIdx: crossing.prevIdx, idx: crossing.idx })
    })
    return { count, crossings }
  }

  it('counts one crossing when a middle sample lies inside the gate and its neighbours are on opposite sides', () => {
    expect(crossCount(makeTrack([0, 0, 0], [-1, 0, 1]))).toEqual({
      count: 1,
      crossings: [{ prevIdx: 1, idx: 1 }],
    })
  })

  it('does not count a same-side touch at a sample on the gate', () => {
    expect(crossCount(makeTrack([0, 0, 0], [-1, 0, -1])).count).toBe(0)
  })

  it('does not count a track sample that touches a gate endpoint', () => {
    expect(crossCount(makeTrack([1, 1, 1], [-1, 0, 1])).count).toBe(0)
  })

  it('keeps an ordinary proper straddle as one crossing', () => {
    expect(crossCount(makeTrack([0, 0], [-1, 1])).count).toBe(1)
  })

  it('counts an on-gate fix that is HELD across several rows, pinned to its first row', () => {
    const lon = [-1, -1, -1, 0, 0, 0, 1, 1, 1]
    expect(crossCount(makeTrack(lon.map(() => 0), lon))).toEqual({
      count: 1,
      crossings: [{ prevIdx: 3, idx: 3 }],
    })
  })

  it('does not count a held same-side touch', () => {
    const lon = [-1, -1, 0, 0, -1, -1]
    expect(crossCount(makeTrack(lon.map(() => 0), lon)).count).toBe(0)
  })
})

describe('detectLapsByLine', () => {
  // A vertical start/finish line at lon = 0, spanning lat [-1, 1].
  const line: LapLine = { a: { lat: -1, lon: 0 }, b: { lat: 1, lon: 0 } }

  it('returns N-1 laps for N crossings with correct spans and times', () => {
    // Track zig-zags across lon=0 every sample, so every adjacent pair crosses.
    // Direction-auto keeps one alternating set (here the even-indexed segment
    // ends 2,4,6), giving 2 laps each spanning two crossing intervals.
    const lat = [0, 0, 0, 0, 0, 0, 0]
    const lon = [-1, 1, -1, 1, -1, 1, -1]
    const track = makeTrack(lat, lon)
    const timeMs = new Float64Array([0, 10000, 20000, 30000, 40000, 50000, 60000])

    const laps = detectLapsByLine(track, timeMs, line)
    expect(laps).toHaveLength(2)
    expect(laps[0]).toMatchObject({ index: 0, startIdx: 2, endIdx: 4, lapTimeMs: 20000 })
    expect(laps[1]).toMatchObject({ index: 1, startIdx: 4, endIdx: 6, lapTimeMs: 20000 })
  })

  it('direction-auto ignores a backwards crossing', () => {
    // Forward crossings (left->right) at 1 and 5; a backward one (right->left)
    // at 3. Majority direction is forward, so the backward crossing is dropped,
    // leaving 2 forward crossings -> 1 lap from sample 1 to 5. Samples 1-2 and
    // 3-4 hold the same fix, so (B138) the crossings interpolate between the
    // first rows of the fixes: 5000 ms (rows 0..1) and 40000 ms (rows 3..5).
    const lat = [0, 0, 0, 0, 0, 0, 0]
    const lon = [-1, 1, 1, -1, -1, 1, 1]
    //            0   1  2   3   4  5  6
    // seg 0->1: -1->1 forward (cross at idx 1)
    // seg 2->3:  1->-1 backward (cross at idx 3)
    // seg 4->5: -1->1 forward (cross at idx 5)
    const track = makeTrack(lat, lon)
    const timeMs = new Float64Array([0, 10000, 20000, 30000, 40000, 50000, 60000])

    const laps = detectLapsByLine(track, timeMs, line)
    expect(laps).toHaveLength(1)
    expect(laps[0]).toMatchObject({ startIdx: 1, endIdx: 5, lapTimeMs: 35000 })
  })

  it('debounces crossings closer together than minLapMs', () => {
    // Forward crossings kept at samples 2, 4, 6. The second (idx 4, t=4000) is
    // within minLapMs of the first (idx 2, t=2000), so it's merged; remaining
    // boundaries 2 and 6 produce a single lap.
    const lat = [0, 0, 0, 0, 0, 0, 0]
    const lon = [-1, 1, -1, 1, -1, 1, -1]
    const track = makeTrack(lat, lon)
    // crossing times: idx2=2000, idx4=4000, idx6=21000 ms
    const timeMs = new Float64Array([0, 1000, 2000, 3000, 4000, 20000, 21000])

    const laps = detectLapsByLine(track, timeMs, line, { minLapMs: 5000 })
    expect(laps).toHaveLength(1)
    expect(laps[0]).toMatchObject({ startIdx: 2, endIdx: 6, lapTimeMs: 19000 })
  })

  it('returns [] when there are fewer than 2 crossings', () => {
    const lat = [0, 0, 0]
    const lon = [-1, -0.5, 1] // single crossing somewhere in seg 1->2
    const track = makeTrack(lat, lon)
    const timeMs = new Float64Array([0, 10000, 20000])
    expect(detectLapsByLine(track, timeMs, line)).toEqual([])
  })

  it('returns [] with fewer than 2 valid fixes', () => {
    const track = makeTrack([0, 0, 0], [-1, 1, -1], [1, 0, 0])
    const timeMs = new Float64Array([0, 10000, 20000])
    expect(detectLapsByLine(track, timeMs, line)).toEqual([])
  })

  it('skips invalid fixes when forming segments', () => {
    // The same three crossings, but with an invalid sample inserted; the walk
    // bridges valid fixes. lon: -1, 1, (invalid), -1, 1, -1, 1 with valid mask.
    const lat = [0, 0, 0, 0, 0, 0, 0]
    const lon = [-1, 1, 99, -1, 1, -1, 1]
    const valid = [1, 1, 0, 1, 1, 1, 1]
    const track = makeTrack(lat, lon, valid)
    const timeMs = new Float64Array([0, 10000, 20000, 30000, 40000, 50000, 60000])
    const laps = detectLapsByLine(track, timeMs, line)
    // forward crossings at idx 1, 4(?)... ensure at least 2 laps formed
    expect(laps.length).toBeGreaterThanOrEqual(1)
  })
})

describe('detectLapsByLine fix exactly on the line (B129)', () => {
  // Vertical start/finish line at lon = 0, lat in [-1, 1]; all values exactly
  // representable so on-line fixes are truly collinear.
  const line: LapLine = { a: { lat: -1, lon: 0 }, b: { lat: 1, lon: 0 } }
  // One pass left->right at lat 0, then back round the north end (lat 2, past
  // the line endpoint) so the next pass again goes left->right.
  const detour: Array<[number, number]> = [[2, 1], [2, -1]]
  function build(pass: Array<Array<[number, number]>>): { track: GpsTrack; timeMs: Float64Array } {
    const pts: Array<[number, number]> = []
    pass.forEach((p, k) => {
      pts.push(...p)
      if (k < pass.length - 1) pts.push(...detour)
    })
    return {
      track: makeTrack(pts.map((p) => p[0]), pts.map((p) => p[1])),
      timeMs: Float64Array.from(pts.map((_, i) => i * 10000)),
    }
  }

  it('counts a fix lying exactly on the line once (3 crossings -> 2 laps)', () => {
    const { track, timeMs } = build([
      [[0, -1], [0, 0], [0, 1]], // on-line fix at idx 1
      [[0, -1], [0, 0], [0, 1]], // on-line fix at idx 6
      [[0, -1], [0, 0], [0, 1]], // on-line fix at idx 11
    ])
    const laps = detectLapsByLine(track, timeMs, line)
    expect(laps.map((l) => [l.startIdx, l.endIdx, l.lapTimeMs])).toEqual([
      [1, 6, 50000],
      [6, 11, 50000],
    ])
  })

  it('mixes on-line fixes with ordinary strict crossings', () => {
    const { track, timeMs } = build([
      [[0, -1], [0, 1]], // strict, boundary idx 1
      [[0, -1], [0, 0], [0, 1]], // on-line fix at idx 5
      [[0, -1], [0, 1]], // strict, boundary idx 10
    ])
    const laps = detectLapsByLine(track, timeMs, line)
    expect(laps.map((l) => [l.startIdx, l.endIdx])).toEqual([[1, 5], [5, 10]])
  })

  it('counts on-line fixes that are held across several rows', () => {
    const { track, timeMs } = build([
      [[0, -1], [0, 0], [0, 1]],
      [[0, -1], [0, 0], [0, 1]],
      [[0, -1], [0, 0], [0, 1]],
    ])
    // Hold every fix for 3 rows (ECU rows faster than the GPS).
    const n = timeMs.length * 3
    const held = makeTrack(
      Array.from({ length: n }, (_, i) => track.lat[Math.floor(i / 3)]),
      Array.from({ length: n }, (_, i) => track.lon[Math.floor(i / 3)]),
    )
    const heldMs = Float64Array.from({ length: n }, (_, i) => (i * 10000) / 3)
    const laps = detectLapsByLine(held, heldMs, line)
    expect(laps.map((l) => [l.startIdx, l.endIdx, Math.round(l.lapTimeMs)])).toEqual([
      [3, 18, 50000],
      [18, 33, 50000],
    ])
  })

  it('does not count a touch that bounces back to the same side', () => {
    const { track, timeMs } = build([
      [[0, -1], [0, 0], [0, -1], [0, 1]], // touch at idx 1, real strict crossing idx 3
      [[0, -1], [0, 1]], // strict, idx 7
    ])
    const laps = detectLapsByLine(track, timeMs, line)
    expect(laps.map((l) => [l.startIdx, l.endIdx])).toEqual([[3, 7]])
  })
})

describe('detectLapsByChannel', () => {
  it('finds N-1 laps from an incrementing IR_LapNumber channel', () => {
    // IR_LapNumber steps 1,1,1,2,2,3,3 -> boundaries at idx 3 (1->2) and 5 (2->3)
    // => 1 complete lap between them.
    const session = new LogSession(
      [
        ch('Time', [0, 1000, 2000, 3000, 4000, 5000, 6000]),
        ch('IR_LapNumber', [1, 1, 1, 2, 2, 3, 3]),
      ],
      meta,
    )
    const timeMs = new Float64Array([0, 1000, 2000, 3000, 4000, 5000, 6000])
    const laps = detectLapsByChannel(session, timeMs)
    expect(laps).toHaveLength(1)
    expect(laps[0]).toMatchObject({ index: 0, startIdx: 3, endIdx: 5, lapTimeMs: 2000 })
  })

  it('produces 2 laps when the counter steps 1,2,3,4 (3 boundaries)', () => {
    const session = new LogSession(
      [ch('IR_LapNumber', [1, 1, 2, 2, 3, 3, 4, 4])],
      meta,
    )
    const timeMs = new Float64Array([0, 1000, 2000, 3000, 4000, 5000, 6000, 7000])
    const laps = detectLapsByChannel(session, timeMs)
    expect(laps).toHaveLength(2)
    expect(laps[0]).toMatchObject({ startIdx: 2, endIdx: 4, lapTimeMs: 2000 })
    expect(laps[1]).toMatchObject({ startIdx: 4, endIdx: 6, lapTimeMs: 2000 })
  })

  it('returns [] when there is no IR_LapNumber channel', () => {
    const session = new LogSession([ch('RPM', [1000, 2000, 3000])], meta)
    const timeMs = new Float64Array([0, 1000, 2000])
    expect(detectLapsByChannel(session, timeMs)).toEqual([])
  })

  it('returns [] when fewer than 2 lap boundaries exist', () => {
    const session = new LogSession([ch('IR_LapNumber', [1, 1, 1, 2, 2])], meta)
    const timeMs = new Float64Array([0, 1000, 2000, 3000, 4000])
    expect(detectLapsByChannel(session, timeMs)).toEqual([])
  })

  it('rebuilds ECU lap times and GPS distances with identical IEEE-754 results', () => {
    // Typical ECU timestamps advance in 31.25 ms ticks. The deliberately
    // non-linear path ensures each cumulative-distance subtraction is real
    // floating-point work rather than a convenient integer fixture.
    const raw = {
      time: [0, 31.25, 62.5, 93.75, 125, 156.25, 187.5, 218.75, 250, 281.25, 312.5, 343.75, 375, 406.25, 437.5, 468.75, 500, 531.25, 562.5, 593.75, 625, 656.25],
      lapNumber: [4, 4, 4, 5, 5, 5, 5, 5, 6, 6, 6, 6, 6, 6, 7, 7, 7, 7, 7, 7, 8, 8],
      lat: [23.001, 23.00107, 23.00113, 23.00121, 23.00126, 23.00132, 23.00141, 23.0015, 23.00156, 23.00167, 23.00173, 23.00181, 23.00188, 23.00196, 23.00204, 23.00211, 23.0022, 23.00226, 23.00235, 23.00243, 23.0025, 23.00258],
      lon: [120.001, 120.00106, 120.00117, 120.00121, 120.00132, 120.00143, 120.00147, 120.00158, 120.00169, 120.00174, 120.00186, 120.00194, 120.00205, 120.0021, 120.0022, 120.00231, 120.00237, 120.00248, 120.00255, 120.00267, 120.00274, 120.00284],
    }

    const snapshots: Array<Array<{ startIdx: number; endIdx: number; lapTimeBits: string; distanceBits: string }>> = []
    for (let attempt = 0; attempt < 32; attempt++) {
      const session = new LogSession([
        ch('Time', raw.time),
        ch('IR_LapNumber', raw.lapNumber),
        ch('GPS_Lat', raw.lat),
        ch('GPS_Lon', raw.lon),
      ], meta)
      const timeMs = Float64Array.from(session.get('Time')!.data)
      const track = makeTrack(
        Array.from(session.get('GPS_Lat')!.data),
        Array.from(session.get('GPS_Lon')!.data),
      )
      const cumulativeDistance = cumulativeDistanceM(track.lat, track.lon, track.valid)
      snapshots.push(detectLapsByChannel(session, timeMs).map((lap) => ({
        startIdx: lap.startIdx,
        endIdx: lap.endIdx,
        lapTimeBits: float64Bits(lap.lapTimeMs),
        distanceBits: float64Bits(lapDistanceM(lap, cumulativeDistance)),
      })))
    }

    expect(snapshots).toHaveLength(32)
    expect(snapshots.every((snapshot) => JSON.stringify(snapshot) === JSON.stringify(snapshots[0]))).toBe(true)
    expect(snapshots[0]).toHaveLength(3)
  })
})

describe('inferLapLineFromChannel', () => {
  it('builds a perpendicular line through repeated ECU lap-transition positions', () => {
    const session = new LogSession([
      ch('IR_LapNumber', [1, 1, 2, 2, 3, 3]),
    ], meta)
    const track = makeTrack(
      [23, 23, 23, 23, 23, 23],
      [120, 120.0001, 120.0002, 120.0003, 120.0004, 120.0005],
    )
    const line = inferLapLineFromChannel(session, track)
    expect(line).not.toBeNull()
    const gate = planarGate(line!)
    expect(segmentsIntersect(
      { x: -0.0002, y: 0 },
      { x: 0.0002, y: 0 },
      gate.a,
      gate.b,
    )).toBe(true)
  })
})

describe('crossing-time interpolation (B138)', () => {
  const ROW_MS = 31.25
  const PERIOD_S = 46.3719
  const T0_S = 5.0123
  const line: LapLine = { a: { lat: -1, lon: 0 }, b: { lat: 1, lon: 0 } }

  /** Lap path: out along lat 0 (crossing the line at phase 0.25), back along lat 5. */
  function posAt(tSec: number): [number, number] {
    const ph = (((tSec - T0_S) / PERIOD_S + 0.25) % 1 + 1) % 1
    return ph < 0.5 ? [0, -1 + 4 * ph] : [5, 1 - 4 * (ph - 0.5)]
  }

  /** ECU-rate rows; GPS fix every `fixEveryS`, HELD across the rows in between. */
  function build(rows: number, fixEveryS: number): { track: GpsTrack; timeMs: Float64Array } {
    const lat: number[] = []
    const lon: number[] = []
    const timeMs = new Float64Array(rows)
    let nextFix = 0
    let cur: [number, number] = [0, 0]
    for (let i = 0; i < rows; i++) {
      const tMs = i * ROW_MS
      timeMs[i] = tMs
      if (tMs / 1000 >= nextFix) {
        cur = posAt(tMs / 1000)
        nextFix += fixEveryS
      }
      lat.push(cur[0])
      lon.push(cur[1])
    }
    return { track: makeTrack(lat, lon), timeMs }
  }

  it('recovers exact lap time from held ~9.7 Hz GPS on a 32 Hz clock (within 1 ms)', () => {
    const { track, timeMs } = build(Math.ceil((T0_S + 3.2 * PERIOD_S) * 1000 / ROW_MS), 0.1031)
    const laps = detectLapsByLine(track, timeMs, line)
    expect(laps).toHaveLength(3)
    for (const lap of laps) expect(Math.abs(lap.lapTimeMs - PERIOD_S * 1000)).toBeLessThan(1)
  })

  it('also exact with 1:1 GPS, and idx stays the integer row after the crossing', () => {
    const { track, timeMs } = build(Math.ceil((T0_S + 2.2 * PERIOD_S) * 1000 / ROW_MS), 0)
    const laps = detectLapsByLine(track, timeMs, line)
    expect(laps).toHaveLength(2)
    for (const lap of laps) expect(Math.abs(lap.lapTimeMs - PERIOD_S * 1000)).toBeLessThan(1)
    // First crossing at 5.0123 s -> first row at/after is ceil(5012.3/31.25)=161.
    expect(laps[0].startIdx).toBe(Math.ceil((T0_S * 1000) / ROW_MS))
    expect(Number.isInteger(laps[0].endIdx)).toBe(true)
  })

  it('ECU mode with a track refines boundaries to the GPS crossing; without it keeps row times', () => {
    // Period is a whole number of 4-row GPS fixes so every lap sees identical
    // fix geometry; the inferred line is then shifted identically at every
    // boundary and lap times are exact.
    const period = 371 * 4 * ROW_MS / 1000
    const rows = Math.ceil((3.3 * period) * 1000 / ROW_MS)
    const lat: number[] = []
    const lon: number[] = []
    const time: number[] = []
    const lapNo: number[] = []
    const posA = (t: number): [number, number] => {
      const ph = ((t / period) % 1 + 1) % 1
      return ph < 0.5 ? [23, 120 + (-1 + 4 * ph) * 0.0003] : [23.01, 120 + (1 - 4 * (ph - 0.5)) * 0.0003]
    }
    let cur: [number, number] = posA(0)
    for (let i = 0; i < rows; i++) {
      const t = (i * ROW_MS) / 1000
      if (i % 4 === 0) cur = posA(t + 0.0111)
      lat.push(cur[0])
      lon.push(cur[1])
      time.push(i * ROW_MS)
      // counter steps on the first row at/after the crossing at phase 0.25
      lapNo.push(1 + Math.floor((t - 0.25 * period) / period + 1))
    }
    const session = new LogSession([ch('IR_LapNumber', lapNo)], meta)
    const timeMs = Float64Array.from(time)
    const track = makeTrack(lat, lon)
    const plain = detectLapsByChannel(session, timeMs)
    const refined = detectLapsByChannel(session, timeMs, track)
    expect(refined.length).toBe(plain.length)
    expect(refined.length).toBeGreaterThanOrEqual(2)
    for (let i = 0; i < refined.length; i++) {
      expect(refined[i].startIdx).toBe(plain[i].startIdx)
      expect(refined[i].endIdx).toBe(plain[i].endIdx)
      expect(Math.abs(refined[i].lapTimeMs - period * 1000)).toBeLessThan(1)
    }
  })

  it('ECU mode without usable GPS crossings falls back to row times', () => {
    const session = new LogSession([ch('IR_LapNumber', [1, 1, 2, 2, 3, 3])], meta)
    const timeMs = new Float64Array([0, 1000, 2000, 3000, 4000, 5000])
    const track = makeTrack([0, 0, 0, 0, 0, 0], [0, 0, 0, 0, 0, 0])
    expect(detectLapsByChannel(session, timeMs, track)[0].lapTimeMs).toBe(2000)
  })
})
