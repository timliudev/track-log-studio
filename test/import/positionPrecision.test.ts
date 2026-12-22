import { describe, it, expect } from 'vitest'
import { parseVbo } from '@/domain/import/vbo/parseVbo'
import { nmeaToSession } from '@/domain/import/nmea/nmeaToSession'
import { parsePlainCsv } from '@/domain/import/csv/parsePlainCsv'
import { parseLoga } from '@/domain/parsing/LogaParser'
import { convertToVbo } from '@/domain/export/vbo/VboExporter'
import { extractGpsTrack } from '@/domain/analysis/gpsTrack'
import { nmeaChecksum } from '@/domain/export/nmeaChecksum'
import type { LogSession } from '@/domain/model/LogSession'
import { loadFixture } from '../fixtures'

// Float32 steps longitude by 7.6e-6 degrees (~0.8 m) around 121 E.
const LAT = 24.8425923
const LON = 121.2006117

/** Matches a first-row position to within 5e-7 degrees. */
function near(lat = LAT, lon = LON): unknown[] {
  return [expect.closeTo(lat, 6), expect.closeTo(lon, 6)]
}

function position(s: LogSession): number[] {
  return [s.get('GPS_Lat')!.data[0], s.get('GPS_Lon')!.data[0]]
}

/** Metres along the track, equirectangular. */
function pathLength(s: LogSession): number {
  const { lat, lon } = extractGpsTrack(s)
  let m = 0
  for (let i = 1; i < lat.length; i++) {
    const dy = (lat[i] - lat[i - 1]) * 111_320
    const dx = (lon[i] - lon[i - 1]) * 111_320 * Math.cos((lat[i] * Math.PI) / 180)
    m += Math.hypot(dx, dy)
  }
  return m
}

/** A .vbo of a circle of about 100 m radius sampled every ~0.3 m. */
function circleVbo(): string {
  const rows: string[] = []
  for (let i = 0; i < 2000; i++) {
    const a = (i / 2000) * 2 * Math.PI
    const lat = LAT + 0.0009 * Math.sin(a)
    const lon = LON + 0.00099 * Math.cos(a)
    rows.push(`${(lat * 60).toFixed(5)} ${(lon * -60).toFixed(5)}`)
  }
  return ['[column names]', 'lat long', '[data]', ...rows].join('\r\n')
}

describe('importers keep position precision', () => {
  it('.vbo', () => {
    const row = `${(LAT * 60).toFixed(5)} ${(LON * -60).toFixed(5)}`
    expect(position(parseVbo(`[column names]\r\nlat long\r\n[data]\r\n${row}`))).toEqual(near())
  })

  it('.vbo round trip keeps the path length', () => {
    const once = parseVbo(circleVbo())
    const exact = 2 * Math.PI * 100.2
    expect(Math.abs(pathLength(once) / exact - 1)).toBeLessThan(0.005)
    const twice = parseVbo(convertToVbo(once, 'x.vbo')[0].content)
    expect(Math.abs(pathLength(twice) / pathLength(once) - 1)).toBeLessThan(0.001)
  })

  it('.nmea', () => {
    const body = 'GPRMC,120000.000,A,2450.5554,N,12112.0367,E,30.78,24.1,091026,,,A'
    expect(position(nmeaToSession(`$${body}*${nmeaChecksum(body)}`))).toEqual(
      near(24 + 50.5554 / 60, 121 + 12.0367 / 60),
    )
  })

  it('.csv', () => {
    expect(position(parsePlainCsv(`Time,GPS_Lat,GPS_Lon\n0,${LAT},${LON}`))).toEqual(near())
  })

  it('.loga phone GPS (decimal degrees)', () => {
    const text = loadFixture('mxApp.loga')
    const lines = text.split(/\r?\n/)
    const start = lines.findIndex((l) => l.startsWith('Time,'))
    const names = lines[start].split(',')
    const first = lines.slice(start + 1).find((l) => /^\d/.test(l))!.split(',')
    const raw = (name: string) => Number(first[names.indexOf(name)])
    const s = parseLoga(text)
    expect(s.get('Phone_GPS_Latitude')!.data[0]).toBe(raw('Phone_GPS_Latitude'))
    expect(s.get('Phone_GPS_Longitude')!.data[0]).toBe(raw('Phone_GPS_Longitude'))
    expect(s.get('RPM')!.data).toBeInstanceOf(Float32Array)
  })
})
