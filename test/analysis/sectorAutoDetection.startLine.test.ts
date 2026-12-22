import { describe, expect, it } from 'vitest'
import { detectSectorGates } from '@/domain/analysis/sectorAutoDetection'
import { detectCorners } from '@/domain/analysis/cornerDetection'
import type { GpsTrack } from '@/domain/analysis/gpsTrack'
import type { Lap } from '@/domain/model/Lap'
import { LogSession } from '@/domain/model/LogSession'

/** A straight 3 km track (5 m per sample). The corners come from the lean
 *  angle channel, which can put an apex right beside a lap boundary. */
function straightTrack(): GpsTrack {
  const n = 601
  const lat = new Float64Array(n).fill(23)
  const lon = Float64Array.from({ length: n }, (_, i) => 120 + (i * 5) / (111320 * Math.cos((23 * Math.PI) / 180)))
  return { lat, lon, valid: new Uint8Array(n).fill(1) }
}

function leanSession(apexes: number[]): LogSession {
  const data = Float32Array.from({ length: 601 }, (_, i) =>
    Math.max(0, ...apexes.map((a) => 40 - 8 * Math.abs(i - a))),
  )
  return new LogSession([{ name: 'TC_Lean_Angle', rawName: 'TC_Lean_Angle', description: undefined, data }], {
    formatId: 'synthetic',
    createdDate: null,
    headerInfo: {},
  })
}

const lap: Lap = { index: 0, startIdx: 0, endIdx: 600, lapTimeMs: 30000 }

describe('detectSectorGates — corners on the start/finish line', () => {
  const track = straightTrack()

  // The line sits at the lap's two ends; within the corner detector's own
  // minimum spacing (1% of the lap, here 30 m; 15 m floor) of either, a gate would
  // cut a sliver sector.
  it.each([
    ['just after the start', 5],
    ['just before the end', 595],
  ])('drops a corner %s', (_name, apex) => {
    const session = leanSession([apex, 300])
    expect(detectCorners(session, track, 0, 600).corners).toHaveLength(2)
    expect(detectSectorGates(session, track, [lap], [])).toHaveLength(1)
  })

  it('keeps every corner well clear of the line', () => {
    expect(detectSectorGates(leanSession([10, 300, 590]), track, [lap], [])).toHaveLength(3)
  })
})
