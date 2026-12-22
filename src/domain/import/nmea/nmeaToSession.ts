import { parseNmea, type NmeaFix } from './NmeaReader'
import { LogSession } from '@/domain/model/LogSession'
import type { Channel } from '@/domain/model/types'
import { float64Data } from '@/domain/model/channelData'
import { utcDayUnwrapper } from '@/domain/model/utcDay'

/** The recorded UTC time of day, in the same channels the .vbo importer emits. */
function utcClockChannels(fixes: readonly NmeaFix[]): Channel[] {
  const clock = (
    name: string,
    description: string,
    unit: string,
    part: (timeMs: number) => number,
  ): Channel => ({
    name,
    rawName: name,
    description,
    unit,
    data: Float32Array.from(fixes, (f) => Math.floor(part(f.timeMs))),
  })
  return [
    clock('GPS_UTC_hh', 'GPS UTC hours', 'h', (t) => t / 3_600_000),
    clock('GPS_UTC_mm', 'GPS UTC minutes', 'min', (t) => (t / 60_000) % 60),
    clock('GPS_UTC_ss', 'GPS UTC seconds', 's', (t) => (t / 1000) % 60),
    clock('GPS_UTC_ms', 'GPS UTC milliseconds', 'ms', (t) => t % 1000),
  ]
}

export function nmeaToSession(text: string): LogSession {
  const { fixes, exportMetadata } = parseNmea(text)
  const n = fixes.length
  const time = new Float32Array(n)
  const lat = float64Data(n)
  const lon = float64Data(n)
  const speed = new Float32Array(n)
  const course = new Float32Array(n)
  let createdDate: Date | null = null
  if (n > 0) {
    const unwrapped = fixes.map((f) => f.timeMs).map(utcDayUnwrapper())
    const t0 = unwrapped.find((t) => Number.isFinite(t)) ?? NaN
    for (let i = 0; i < n; i++) {
      time[i] = unwrapped[i] - t0
      lat[i] = fixes[i].lat
      lon[i] = fixes[i].lon
      speed[i] = fixes[i].speedKnots * 1.852
      course[i] = fixes[i].course
    }
    // The instant of the first sample (elapsed 0), worked back from the first
    // RMC that has both a date and a time.
    const k = fixes.findIndex((f) => Number.isFinite(f.dayMs) && Number.isFinite(f.timeMs))
    if (k >= 0) createdDate = new Date(fixes[k].dayMs + fixes[k].timeMs - (unwrapped[k] - t0))
  }
  const channels: Channel[] = [
    { name: 'Time', rawName: 'Time', description: undefined, unit: 'ms', data: time },
    { name: 'GPS_Lat', rawName: 'GPS_Lat', description: 'GPS Latitude (°)', unit: '°', data: lat },
    { name: 'GPS_Lon', rawName: 'GPS_Lon', description: 'GPS Longitude (°)', unit: '°', data: lon },
    { name: 'GPS_Speed', rawName: 'GPS_Speed', description: 'GPS Speed (km/h)', unit: 'km/h', data: speed },
    { name: 'GPS_Course', rawName: 'GPS_Course', description: 'GPS Course (°)', unit: '°', data: course },
  ]
  if (fixes.some((f) => Number.isFinite(f.timeMs))) channels.push(...utcClockChannels(fixes))
  return new LogSession(channels, {
    formatId: 'nmea',
    createdDate,
    headerInfo: {},
    exportMetadata,
  })
}
