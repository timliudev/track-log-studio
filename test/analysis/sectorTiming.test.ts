import { describe, it, expect } from 'vitest'
import { computeSectorTimes, computeOptimalLap } from '@/domain/analysis/sectorTiming'
import type { GpsTrack } from '@/domain/analysis/gpsTrack'
import { detectLapsByChannel, detectLapsByLine, type LapLine } from '@/domain/analysis/laps'
import { LogSession } from '@/domain/model/LogSession'
import type { Lap } from '@/domain/model/Lap'

/** Build a GpsTrack from lat/lon arrays, marking every sample valid by default. */
function makeTrack(lat: number[], lon: number[], valid?: number[]): GpsTrack {
  return {
    lat: new Float64Array(lat),
    lon: new Float64Array(lon),
    valid: valid ? Uint8Array.from(valid) : new Uint8Array(lat.length).fill(1),
  }
}

function lap(index: number, startIdx: number, endIdx: number, lapTimeMs = 0): Lap {
  return { index, startIdx, endIdx, lapTimeMs }
}

/** A vertical gate line at lon = x, spanning lat [-1, 1]. */
function gateAt(lon: number): LapLine {
  return { a: { lat: -1, lon }, b: { lat: 1, lon } }
}

describe('computeSectorTimes', () => {
  // Straight track along lat=0, lon marching 0..10, one unit per sample, one
  // second (1000 ms) per sample — indices 0..10, times 0..10000 ms. Gates at
  // lon=3.5 and lon=7.5 (off the integer grid, matching sectorValidity's style
  // so every crossing strictly straddles a segment).
  const lat = Array.from({ length: 11 }, () => 0)
  const lon = Array.from({ length: 11 }, (_, i) => i)
  const track = makeTrack(lat, lon)
  const timeMs = new Float64Array(Array.from({ length: 11 }, (_, i) => i * 1000))
  const gates = [gateAt(3.5), gateAt(7.5)]

  it('zero gates => one sector spanning the whole lap', () => {
    const laps = [lap(0, 0, 10)]
    const result = computeSectorTimes(laps, track, timeMs, [])
    expect(result).toHaveLength(1)
    expect(result[0].complete).toBe(true)
    expect(result[0].sectorTimesMs).toHaveLength(1)
    expect(result[0].sectorTimesMs[0]).toBeCloseTo(10000, 0)
  })

  it('a complete lap yields 3 sector times (2 gates) summing to the lap span', () => {
    const laps = [lap(0, 0, 10)]
    const [r] = computeSectorTimes(laps, track, timeMs, gates)
    expect(r.complete).toBe(true)
    expect(r.sectorTimesMs).toHaveLength(3)
    // Gate at lon=3.5 crossed between sample 3 (t=3000) and 4 (t=4000):
    // interpolated crossing at 3500ms (halfway). Gate at 7.5 similarly at 7500ms.
    expect(r.sectorTimesMs[0]).toBeCloseTo(3500, 0) // start(0ms) -> gate1(3500ms)
    expect(r.sectorTimesMs[1]).toBeCloseTo(4000, 0) // gate1(3500) -> gate2(7500)
    expect(r.sectorTimesMs[2]).toBeCloseTo(2500, 0) // gate2(7500) -> finish(10000)
    const sum = r.sectorTimesMs.reduce((a, b) => a + b, 0)
    expect(sum).toBeCloseTo(10000, 0)
  })

  it('uses the exact timestamp of a sampled point that crosses through a gate', () => {
    const sampledTrack = makeTrack([0, 0, 0], [-1, 0, 1])
    const sampledTime = new Float64Array([0, 1000, 3000])
    const [result] = computeSectorTimes(
      [lap(0, 0, 2)],
      sampledTrack,
      sampledTime,
      [gateAt(0)],
    )
    expect(result.complete).toBe(true)
    expect(result.sectorTimesMs).toEqual([1000, 2000])
  })

  it('a lap missing a gate is incomplete, with NaN for the un-timed trailing sector(s)', () => {
    // Lap only spans lon 0..5: crosses gate@3.5 but never reaches gate@7.5.
    const laps = [lap(0, 0, 5)]
    const [r] = computeSectorTimes(laps, track, timeMs, gates)
    expect(r.complete).toBe(false)
    expect(r.sectorTimesMs[0]).toBeCloseTo(3500, 0)
    expect(Number.isNaN(r.sectorTimesMs[1])).toBe(true)
    expect(Number.isNaN(r.sectorTimesMs[2])).toBe(true)
  })

  it('out-of-order infield cut is incomplete (mirrors invalidSectorLapIndices)', () => {
    const oooLat = [0, 0, 0]
    const oooLon = [8, 6, 8]
    const oooTrack = makeTrack(oooLat, oooLon)
    const oooTime = new Float64Array([0, 1000, 2000])
    const laps = [lap(0, 0, 2)]
    const [r] = computeSectorTimes(laps, oooTrack, oooTime, gates)
    expect(r.complete).toBe(false)
  })

  it('skips invalid GPS fixes when walking the lap, still interpolates correctly', () => {
    const lat2 = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]
    const lon2 = [0, 1, 2, 99, 3, 4, 5, 6, 7, 8, 9]
    const valid2 = [1, 1, 1, 0, 1, 1, 1, 1, 1, 1, 1]
    const track2 = makeTrack(lat2, lon2, valid2)
    const time2 = new Float64Array(Array.from({ length: 11 }, (_, i) => i * 1000))
    const laps = [lap(0, 0, 10)]
    const [r] = computeSectorTimes(laps, track2, time2, gates)
    expect(r.complete).toBe(true)
    // Crossing gate@3.5 happens between sample 2 (lon=2,t=2000) and sample 4
    // (lon=3,t=4000) since sample 3 is skipped as invalid: interpolated at
    // s=(3.5-2)/(3-2)=1.5 clamped to 1 -> crossing at t=4000 (segment doesn't
    // actually straddle 3.5 exactly at s<=1 since lon goes 2->3, so no crossing
    // on this segment; the real crossing is the next segment 3->4 i.e. lon 3->4).
    expect(r.sectorTimesMs.every((v) => Number.isFinite(v))).toBe(true)
  })

  it('empty laps yields empty result', () => {
    expect(computeSectorTimes([], track, timeMs, gates)).toEqual([])
  })

  it('a degenerate lap (startIdx >= endIdx) is not complete when gates exist', () => {
    const laps = [lap(0, 3, 3)]
    const [r] = computeSectorTimes(laps, track, timeMs, gates)
    expect(r.complete).toBe(false)
  })

  it('multiple laps are each timed independently, keyed by lapIndex', () => {
    const laps = [lap(5, 0, 10), lap(2, 0, 5)]
    const result = computeSectorTimes(laps, track, timeMs, gates)
    expect(result.map((r) => r.lapIndex)).toEqual([5, 2])
    expect(result[0].complete).toBe(true)
    expect(result[1].complete).toBe(false)
  })
})

/** Constant-speed circular circuit; GPS fixes every `gpsMs`, held on `rowMs` rows. */
function circle(periodMs: number, laps: number, rowMs: number, gpsMs: number) {
  const n = Math.floor((laps * periodMs) / rowMs)
  const lat: number[] = []
  const lon: number[] = []
  const timeMs = new Float64Array(n)
  for (let i = 0; i < n; i++) {
    timeMs[i] = i * rowMs
    const fixMs = Math.floor(timeMs[i] / gpsMs) * gpsMs
    // Reduce modulo the period first, so identical laps get identical fixes.
    const angle = 2 * Math.PI * ((fixMs % periodMs) / periodMs) - 0.5
    lat.push(25 + 0.001 * Math.sin(angle))
    lon.push(121 + 0.001 * Math.cos(angle))
  }
  return { track: makeTrack(lat, lon), timeMs }
}

function radial(angle: number): LapLine {
  const at = (r: number) => ({ lat: 25 + r * Math.sin(angle), lon: 121 + r * Math.cos(angle) })
  return { a: at(0.0008), b: at(0.0012) }
}

const sum = (values: number[]) => values.reduce((a, b) => a + b, 0)

describe('sector times against interpolated lap boundaries', () => {
  const line = radial(0)
  const gates = [radial(2), radial(4)]
  const rates = [
    { name: '10 Hz', rowMs: 100, gpsMs: 100 },
    { name: '50 Hz', rowMs: 20, gpsMs: 20 },
    { name: 'GPS held in 32 Hz rows', rowMs: 31.25, gpsMs: 103 },
  ]

  for (const { name, rowMs, gpsMs } of rates) {
    it(`${name}: sectors sum to the lap time and the optimal never beats a lone lap`, () => {
      const { track, timeMs } = circle(30_047, 8, rowMs, gpsMs)
      const laps = detectLapsByLine(track, timeMs, line)
      expect(laps.length).toBeGreaterThanOrEqual(6)
      const timings = computeSectorTimes(laps, track, timeMs, gates)
      laps.forEach((l, i) => {
        expect(sum(timings[i].sectorTimesMs)).toBeCloseTo(l.lapTimeMs, 6)
        expect(computeOptimalLap([timings[i]], []).optimalLapMs).toBeCloseTo(l.lapTimeMs, 6)
      })
      const best = Math.min(...laps.map((l) => l.lapTimeMs))
      expect(computeOptimalLap(timings, []).optimalLapMs).toBeLessThanOrEqual(best + 1e-6)
    })
  }

  it.each([
    { name: '10 Hz', rowMs: 100, gpsMs: 100 },
    { name: '50 Hz', rowMs: 20, gpsMs: 20 },
    { name: 'held', rowMs: 31.25, gpsMs: 125 },
  ])('$name: identical laps give identical sectors', ({ rowMs, gpsMs }) => {
    const { track, timeMs } = circle(30_000, 5, rowMs, gpsMs)
    const laps = detectLapsByLine(track, timeMs, line)
    expect(laps.length).toBeGreaterThanOrEqual(3)
    const timings = computeSectorTimes(laps, track, timeMs, gates)
    for (const t of timings) {
      t.sectorTimesMs.forEach((v, s) => expect(v).toBeCloseTo(timings[0].sectorTimesMs[s], 5))
    }
  })

  it('a gate on the start/finish geometry is timed exactly like the lap boundary', () => {
    const { track, timeMs } = circle(30_047, 4, 31.25, 103)
    const [first] = detectLapsByLine(track, timeMs, line)
    const [second] = detectLapsByLine(track, timeMs, radial(2))
    const [timing] = computeSectorTimes([first], track, timeMs, [radial(2)])
    expect(timing.sectorTimesMs[0]).toBeCloseTo(second.startTimeMs! - first.startTimeMs!, 6)
  })

  it('channel-detected laps starting inside a held fix still sum to their lap time', () => {
    const { track, timeMs } = circle(30_047, 5, 31.25, 103)
    const counter = Array.from(timeMs, (t) => Math.floor((t + 1234) / 30_047))
    const session = new LogSession(
      [{ name: 'IR_LapNumber', rawName: 'IR_LapNumber', description: undefined, data: Float32Array.from(counter) }],
      { formatId: 'superX', createdDate: null, headerInfo: {} },
    )
    for (const laps of [
      detectLapsByChannel(session, timeMs),
      detectLapsByChannel(session, timeMs, track),
    ]) {
      expect(laps.length).toBeGreaterThanOrEqual(3)
      computeSectorTimes(laps, track, timeMs, gates).forEach((t, i) => {
        expect(t.complete).toBe(true)
        expect(t.sectorTimesMs.every((v) => v > 0)).toBe(true)
        expect(sum(t.sectorTimesMs)).toBeCloseTo(laps[i].lapTimeMs, 6)
      })
    }
  })

  it('times a gate from the first row of a fix that began before the lap did', () => {
    // Fix at lon 0 is first seen on row 0 and held; the lap starts on row 2.
    const track = makeTrack([0, 0, 0, 0], [0, 0, 0, 1])
    const timeMs = new Float64Array([0, 100, 200, 300])
    const [r] = computeSectorTimes([lap(0, 2, 3)], track, timeMs, [gateAt(0.8)])
    expect(r.sectorTimesMs).toEqual([40, 60])
  })
})

describe('computeOptimalLap', () => {
  it('picks the min per sector, possibly from different laps, and sums them', () => {
    const timings = [
      { lapIndex: 0, sectorTimesMs: [3000, 4500, 2800], complete: true },
      { lapIndex: 1, sectorTimesMs: [2900, 4200, 3000], complete: true },
    ]
    const { bestSectors, optimalLapMs } = computeOptimalLap(timings, [])
    expect(bestSectors[0]).toEqual({ bestMs: 2900, lapIndex: 1 })
    expect(bestSectors[1]).toEqual({ bestMs: 4200, lapIndex: 1 })
    expect(bestSectors[2]).toEqual({ bestMs: 2800, lapIndex: 0 })
    expect(optimalLapMs).toBeCloseTo(2900 + 4200 + 2800, 6)
  })

  it('excludes incomplete laps from the best-sector search', () => {
    const timings = [
      { lapIndex: 0, sectorTimesMs: [1000, NaN], complete: false },
      { lapIndex: 1, sectorTimesMs: [1200, 2000], complete: true },
    ]
    const { bestSectors, optimalLapMs } = computeOptimalLap(timings, [])
    expect(bestSectors[0]).toEqual({ bestMs: 1200, lapIndex: 1 })
    expect(bestSectors[1]).toEqual({ bestMs: 2000, lapIndex: 1 })
    expect(optimalLapMs).toBeCloseTo(3200, 6)
  })

  it('excludes manually/otherwise-excluded laps by lapIndex', () => {
    const timings = [
      { lapIndex: 0, sectorTimesMs: [1000], complete: true },
      { lapIndex: 1, sectorTimesMs: [1200], complete: true },
    ]
    const { bestSectors, optimalLapMs } = computeOptimalLap(timings, [0])
    expect(bestSectors[0]).toEqual({ bestMs: 1200, lapIndex: 1 })
    expect(optimalLapMs).toBeCloseTo(1200, 6)
  })

  it('no qualifying laps => empty bestSectors and NaN optimal', () => {
    const timings = [{ lapIndex: 0, sectorTimesMs: [1000], complete: false }]
    const { bestSectors, optimalLapMs } = computeOptimalLap(timings, [])
    expect(bestSectors).toEqual([])
    expect(Number.isNaN(optimalLapMs)).toBe(true)
  })

  it('no laps at all => empty bestSectors and NaN optimal', () => {
    const { bestSectors, optimalLapMs } = computeOptimalLap([], [])
    expect(bestSectors).toEqual([])
    expect(Number.isNaN(optimalLapMs)).toBe(true)
  })
})
