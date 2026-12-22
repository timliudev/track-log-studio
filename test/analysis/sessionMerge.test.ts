import { describe, it, expect } from 'vitest'
import { mergeSessions, GPS_CHANNEL_NAMES } from '@/domain/analysis/sessionMerge'
import { float64Data } from '@/domain/model/channelData'
import { extractGpsTrack } from '@/domain/analysis/gpsTrack'
import { LogSession } from '@/domain/model/LogSession'
import type { Channel } from '@/domain/model/types'

function channel(name: string, data: number[], description?: string): Channel {
  return { name, rawName: name, description, data: new Float32Array(data) }
}

/** Base "loga" session: Time + RPM, no (or broken) GPS. */
function makeBase(timeMs: number[], rpm: number[]): LogSession {
  return new LogSession([channel('Time', timeMs), channel('RPM', rpm)], {
    formatId: 'superX',
    createdDate: null,
    headerInfo: {},
  })
}

/** GPS "nmea" session: Time + GPS_Lat/Lon/Speed/Course. */
function makeGps(timeMs: number[], lat: number[], lon: number[], speed: number[], course: number[]): LogSession {
  return new LogSession(
    [
      channel('Time', timeMs),
      channel('GPS_Lat', lat),
      channel('GPS_Lon', lon),
      channel('GPS_Speed', speed),
      channel('GPS_Course', course),
    ],
    { formatId: 'nmea', createdDate: null, headerInfo: {} },
  )
}

describe('mergeSessions', () => {
  it('aligns GPS onto base time axis with zero offset', () => {
    const base = makeBase([0, 1000, 2000, 3000], [1000, 2000, 3000, 4000])
    const gps = makeGps([0, 1000, 2000, 3000], [10, 11, 12, 13], [120, 121, 122, 123], [50, 60, 70, 80], [0, 5, 10, 15])

    const merged = mergeSessions(base, gps, { offsetMs: 0 })
    expect(merged).not.toBeNull()

    const byName = new Map(merged!.map((c) => [c.name, c]))
    expect([...byName.get('GPS_Lat')!.data]).toEqual([10, 11, 12, 13])
    expect([...byName.get('GPS_Speed')!.data]).toEqual([50, 60, 70, 80])
    // Base channels preserved untouched.
    expect([...byName.get('RPM')!.data]).toEqual([1000, 2000, 3000, 4000])
    expect([...byName.get('Time')!.data]).toEqual([0, 1000, 2000, 3000])
  })

  it('applies a positive offset (gps clock ahead of base) by shifting the sampled instant back', () => {
    // gps recorded values that at gps-time T correspond to base-time T - offsetMs (offsetMs added to gps to match base).
    // Use a simple linear ramp in gps so we can predict the interpolated value.
    const gpsTime = [0, 1000, 2000, 3000, 4000]
    const gpsLat = [5, 15, 25, 35, 45] // linear: lat = 5 + gpsTime / 100 (never 0,0 = "no fix")

    const base = makeBase([500, 1500, 2500], [1, 2, 3])
    const gps = makeGps(gpsTime, gpsLat, gpsLat, gpsLat, gpsLat)

    const offsetMs = 500 // gps is 500ms ahead; gpsInstant = baseTime - offsetMs
    const merged = mergeSessions(base, gps, { offsetMs })!
    const lat = merged.find((c) => c.name === 'GPS_Lat')!.data

    // base time 500 -> gpsInstant 0   -> lat 5
    // base time 1500 -> gpsInstant 1000 -> lat 15
    // base time 2500 -> gpsInstant 2000 -> lat 25
    expect(lat[0]).toBeCloseTo(5, 6)
    expect(lat[1]).toBeCloseTo(15, 6)
    expect(lat[2]).toBeCloseTo(25, 6)
  })

  it('produces NaN outside the gps session coverage after offset', () => {
    const base = makeBase([0, 1000, 5000, 9000], [1, 2, 3, 4])
    const gps = makeGps([0, 1000, 2000], [1, 2, 3], [1, 2, 3], [1, 2, 3], [1, 2, 3])

    const merged = mergeSessions(base, gps, { offsetMs: 0 })!
    const lat = merged.find((c) => c.name === 'GPS_Lat')!.data
    expect(lat[0]).toBeCloseTo(1, 6)
    expect(lat[1]).toBeCloseTo(2, 6)
    expect(Number.isNaN(lat[2])).toBe(true) // t=5000 outside gps [0,2000]
    expect(Number.isNaN(lat[3])).toBe(true) // t=9000 outside gps [0,2000]
  })

  it('leaves base channels as the same untouched data (not copied/mutated)', () => {
    const base = makeBase([0, 1000, 2000], [1, 2, 3])
    const rpmChannelBefore = base.get('RPM')!
    const gps = makeGps([0, 1000, 2000], [1, 2, 3], [1, 2, 3], [1, 2, 3], [1, 2, 3])

    const merged = mergeSessions(base, gps, { offsetMs: 0 })!
    const rpmChannelAfter = merged.find((c) => c.name === 'RPM')!
    expect(rpmChannelAfter).toBe(rpmChannelBefore) // same reference, not a copy
  })

  it('replaces an existing broken GPS channel in base rather than duplicating it', () => {
    const base = new LogSession(
      [channel('Time', [0, 1000, 2000]), channel('GPS_Lat', [NaN, NaN, NaN])],
      { formatId: 'superX', createdDate: null, headerInfo: {} },
    )
    const gps = makeGps([0, 1000, 2000], [10, 20, 30], [1, 2, 3], [1, 2, 3], [1, 2, 3])

    const merged = mergeSessions(base, gps, { offsetMs: 0 })!
    const latChannels = merged.filter((c) => c.name === 'GPS_Lat')
    expect(latChannels).toHaveLength(1)
    expect([...latChannels[0].data]).toEqual([10, 20, 30])
  })

  it('only merges channels present in the gps session (skips missing ones)', () => {
    const base = makeBase([0, 1000], [1, 2])
    const gpsPartial = new LogSession(
      [channel('Time', [0, 1000]), channel('GPS_Lat', [1, 2]), channel('GPS_Lon', [3, 4])],
      { formatId: 'nmea', createdDate: null, headerInfo: {} },
    )
    const merged = mergeSessions(base, gpsPartial, { offsetMs: 0 })!
    const names = merged.map((c) => c.name)
    expect(names).toContain('GPS_Lat')
    expect(names).toContain('GPS_Lon')
    expect(names).not.toContain('GPS_Speed')
    expect(names).not.toContain('GPS_Course')
  })

  it('respects a custom gpsChannelNames subset', () => {
    const base = makeBase([0, 1000], [1, 2])
    const gps = makeGps([0, 1000], [1, 2], [3, 4], [5, 6], [7, 8])
    const merged = mergeSessions(base, gps, { offsetMs: 0, gpsChannelNames: ['GPS_Speed'] })!
    const names = merged.map((c) => c.name)
    expect(names).toContain('GPS_Speed')
    expect(names).not.toContain('GPS_Lat')
  })

  it('returns null when base has no time channel', () => {
    const base = new LogSession([channel('RPM', [1, 2, 3])], { formatId: 'superX', createdDate: null, headerInfo: {} })
    const gps = makeGps([0, 1000, 2000], [1, 2, 3], [1, 2, 3], [1, 2, 3], [1, 2, 3])
    expect(mergeSessions(base, gps, { offsetMs: 0 })).toBeNull()
  })

  it('returns null when gps has no time channel', () => {
    const base = makeBase([0, 1000], [1, 2])
    const gpsNoTime = new LogSession([channel('GPS_Lat', [1, 2])], { formatId: 'nmea', createdDate: null, headerInfo: {} })
    expect(mergeSessions(base, gpsNoTime, { offsetMs: 0 })).toBeNull()
  })

  it('returns null when base time channel is empty', () => {
    const base = new LogSession([channel('Time', []), channel('RPM', [])], {
      formatId: 'superX',
      createdDate: null,
      headerInfo: {},
    })
    const gps = makeGps([0, 1000], [1, 2], [1, 2], [1, 2], [1, 2])
    expect(mergeSessions(base, gps, { offsetMs: 0 })).toBeNull()
  })

  it('default gpsChannelNames matches the exported GPS_CHANNEL_NAMES constant', () => {
    expect(GPS_CHANNEL_NAMES).toEqual(['GPS_Lat', 'GPS_Lon', 'GPS_Speed', 'GPS_Course'])
  })
})

describe('mergeSessions — position comes from the merged source', () => {
  const meta = { formatId: 'superX' as const, createdDate: null, headerInfo: {} }

  /** .loga-style deg/min/mmmm GPS channels for a list of [latDeg, latMin, lonDeg, lonMin] rows. */
  function degChannels(rows: [number, number, number, number][], valid?: string[]): Channel[] {
    const col = (name: string, f: (r: [number, number, number, number]) => number) => channel(name, rows.map(f))
    return [
      channel('GPS_Valid', rows.map((_, i) => (valid?.[i] ?? 'A').charCodeAt(0))),
      col('GPS_Lat_deg', (r) => r[0]),
      col('GPS_Lat_min', (r) => r[1]),
      col('GPS_Lat_mmmm', () => 0),
      channel('GPS_Lat_NS', rows.map(() => 'N'.charCodeAt(0))),
      col('GPS_Lon_deg', (r) => r[2]),
      col('GPS_Lon_min', (r) => r[3]),
      col('GPS_Lon_mmmm', () => 0),
      channel('GPS_Lon_EW', rows.map(() => 'E'.charCodeAt(0))),
    ]
  }

  const mergedTrack = (base: LogSession, gps: LogSession, offsetMs = 0) =>
    extractGpsTrack(new LogSession(mergeSessions(base, gps, { offsetMs })!, base.meta))

  it('overrides the base deg/min position and validity channels of a .loga', () => {
    // Base position is stale AND flagged invalid — neither may survive.
    const stale: [number, number, number, number][] = [[23, 0, 120, 0], [23, 0, 120, 0]]
    const base = new LogSession([channel('Time', [0, 1000]), ...degChannels(stale, ['V', 'V'])], meta)
    const gps = makeGps([0, 1000], [48, 48.5], [11, 11.5], [1, 2], [0, 0])

    const track = mergedTrack(base, gps)
    expect([...track.valid]).toEqual([1, 1])
    expect([...track.lat]).toEqual([48, 48.5])
    expect([...track.lon]).toEqual([11, 11.5])
  })

  it('takes position from a source that is itself a deg/min .loga', () => {
    const base = new LogSession([channel('Time', [0, 1000]), ...degChannels([[23, 0, 120, 0], [23, 0, 120, 0]])], meta)
    const gps = new LogSession([channel('Time', [0, 1000]), ...degChannels([[24, 30, 121, 15], [24, 36, 121, 18]])], meta)

    const track = mergedTrack(base, gps)
    expect(track.lat[0]).toBeCloseTo(24.5, 5)
    expect(track.lat[1]).toBeCloseTo(24.6, 5)
    expect(track.lon[0]).toBeCloseTo(121.25, 5)
    expect(track.lon[1]).toBeCloseTo(121.3, 5)
  })

  it('does not interpolate towards a no-fix row of the source', () => {
    const base = makeBase([0, 500, 1000, 1500, 2000], [1, 2, 3, 4, 5])
    const gps = new LogSession(
      [channel('Time', [0, 1000, 2000]), ...degChannels([[24, 0, 121, 0], [0, 0, 0, 0], [24, 0, 121, 0]], ['A', 'V', 'A'])],
      meta,
    )
    const track = mergedTrack(base, gps)
    expect([...track.valid]).toEqual([1, 0, 0, 0, 1])
  })

  it('does not interpolate towards 0,0 no-fix rows of a decimal-degree source', () => {
    const base = makeBase([0, 500, 1000], [1, 2, 3])
    const gps = makeGps([0, 1000], [24, 0], [121, 0], [1, 1], [0, 0])
    const track = mergedTrack(base, gps)
    expect([...track.valid]).toEqual([1, 0, 0])
  })

  it('does not bridge a dropout that shows up as a hole in the source time axis', () => {
    // NMEA import drops void fixes entirely, so a dropout is a time gap.
    const gpsTime = [0, 100, 200, 300, 10_300, 10_400, 10_500]
    const lat = [24, 24.001, 24.002, 24.003, 25, 25.001, 25.002]
    const gps = makeGps(gpsTime, lat, lat, lat, lat)
    const base = makeBase([150, 300, 5000, 10_300, 10_450], [1, 2, 3, 4, 5])
    const track = mergedTrack(base, gps)
    expect([...track.valid]).toEqual([1, 1, 0, 1, 1])
  })

  it('still interpolates between the fixes of a 1 Hz source', () => {
    const gps = makeGps([0, 1000, 2000], [24, 25, 26], [121, 122, 123], [0, 0, 0], [0, 0, 0])
    const track = mergedTrack(makeBase([500, 1500], [1, 2]), gps)
    expect([...track.lat]).toEqual([24.5, 25.5])
  })

  it('leaves the base position alone when the source has none', () => {
    const base = new LogSession([channel('Time', [0, 1000]), ...degChannels([[23, 0, 120, 0], [23, 0, 120, 0]])], meta)
    const gps = new LogSession([channel('Time', [0, 1000]), channel('GPS_Speed', [1, 2])], meta)
    const track = mergedTrack(base, gps)
    expect([...track.lat]).toEqual([23, 23])
  })
})

describe('mergeSessions position precision', () => {
  it('keeps decimal-degree positions in float64', () => {
    const position = (name: string, values: number[]): Channel => {
      const data = float64Data(values.length)
      data.set(values)
      return { name, rawName: name, description: undefined, data }
    }
    const lat = [24.123456789, 24.123466789]
    const lon = [121.123456789, 121.123466789]
    const gps = new LogSession(
      [channel('Time', [0, 1000]), position('GPS_Lat', lat), position('GPS_Lon', lon)],
      { formatId: 'nmea', createdDate: null, headerInfo: {} },
    )

    const merged = mergeSessions(makeBase([0, 1000], [1, 2]), gps, { offsetMs: 0 })!

    expect([...merged.find((c) => c.name === 'GPS_Lat')!.data]).toEqual(lat)
    expect([...merged.find((c) => c.name === 'GPS_Lon')!.data]).toEqual(lon)
  })
})

describe('mergeSessions GPS_Course wrap-around', () => {
  const courseAt = (from: number, to: number, times: number[]): number[] => {
    const gps = makeGps([0, 1000], [10, 11], [120, 121], [1, 1], [from, to])
    const merged = mergeSessions(makeBase(times, times), gps, { offsetMs: 0 })!
    return [...merged.find((c) => c.name === 'GPS_Course')!.data]
  }

  it('interpolates along the shorter arc across north, in both directions', () => {
    expect(courseAt(359, 1, [0, 250, 500, 750, 1000])).toEqual([359, 359.5, 0, 0.5, 1])
    expect(courseAt(1, 359, [250, 500, 750])).toEqual([0.5, 0, 359.5])
  })

  it('stays in [0, 360) after float32 rounding', () => {
    const [course] = courseAt(359, 1, [499.999])
    expect(course).toBeGreaterThanOrEqual(0)
    expect(course).toBeLessThan(360)
  })
})
