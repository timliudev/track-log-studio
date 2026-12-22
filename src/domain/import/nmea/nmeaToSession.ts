import { parseNmea } from './NmeaReader'
import { LogSession } from '@/domain/model/LogSession'
import type { Channel } from '@/domain/model/types'

const DAY_MS = 86_400_000
/** How late (ms) an out-of-order sentence from before midnight may arrive. */
const STRAGGLER_MS = 60_000

/**
 * RMC times are milliseconds within the UTC day; unwrap them into one running
 * axis. Only a drop of more than half a day is a midnight rollover, so a
 * slightly out-of-order sentence stays where it is.
 */
function unwrapUtcDay(timesOfDay: readonly number[]): number[] {
  let day = 0
  let prev = NaN
  return timesOfDay.map((tod) => {
    if (!Number.isFinite(tod)) return NaN
    let t = tod + day * DAY_MS
    if (t < prev - DAY_MS / 2) {
      day++
      t += DAY_MS
    } else if (t > prev + DAY_MS - STRAGGLER_MS) {
      return t - DAY_MS // late sentence from the previous day
    }
    prev = t
    return t
  })
}

export function nmeaToSession(text: string): LogSession {
  const { fixes, exportMetadata } = parseNmea(text)
  const n = fixes.length
  const time = new Float32Array(n)
  const lat = new Float32Array(n)
  const lon = new Float32Array(n)
  const speed = new Float32Array(n)
  const course = new Float32Array(n)
  if (n > 0) {
    const unwrapped = unwrapUtcDay(fixes.map((f) => f.timeMs))
    const t0 = unwrapped[0]
    for (let i = 0; i < n; i++) {
      time[i] = unwrapped[i] - t0
      lat[i] = fixes[i].lat
      lon[i] = fixes[i].lon
      speed[i] = fixes[i].speedKnots * 1.852
      course[i] = fixes[i].course
    }
  }
  const channels: Channel[] = [
    { name: 'Time', rawName: 'Time', description: undefined, unit: 'ms', data: time },
    { name: 'GPS_Lat', rawName: 'GPS_Lat', description: 'GPS Latitude (°)', unit: '°', data: lat },
    { name: 'GPS_Lon', rawName: 'GPS_Lon', description: 'GPS Longitude (°)', unit: '°', data: lon },
    { name: 'GPS_Speed', rawName: 'GPS_Speed', description: 'GPS Speed (km/h)', unit: 'km/h', data: speed },
    { name: 'GPS_Course', rawName: 'GPS_Course', description: 'GPS Course (°)', unit: '°', data: course },
  ]
  return new LogSession(channels, {
    formatId: 'nmea',
    createdDate: null,
    headerInfo: {},
    exportMetadata,
  })
}
