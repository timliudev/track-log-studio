import { describe, it, expect } from 'vitest'
import { LogSession } from '@/domain/model/LogSession'
import type { Channel } from '@/domain/model/types'
import { Rc3NmeaExporter } from '@/domain/export/rc3Nmea/Rc3NmeaExporter'

// Everything here is built from UTC instants and UTC clock channels, so the
// expectations hold in any timezone.

function ch(name: string, values: number[]): Channel {
  return { name, rawName: name, description: undefined, data: Float32Array.from(values) }
}

/** [time, date] of every RMC sentence; rows are [timeMs, hh, mm, ss, ms]. */
function rmc(rows: number[][], createdDate: Date, createdDateIsEnd?: boolean): string[][] {
  const names = ['Time', 'GPS_UTC_hh', 'GPS_UTC_mm', 'GPS_UTC_ss', 'GPS_UTC_ms']
  const session = new LogSession(
    [
      ...names.map((n, c) => ch(n, rows.map((r) => r[c]))),
      ch('GPS_Lat', rows.map(() => 24.8)),
      ch('GPS_Lon', rows.map(() => 121.2)),
    ],
    { formatId: 'super2', createdDate, createdDateIsEnd, headerInfo: {} },
  )
  return new Rc3NmeaExporter()
    .export(session)
    .split('\r\n')
    .filter((l) => l.startsWith('$GPRMC'))
    .map((l) => l.split(','))
    .map((f) => [f[1], f[9]])
}

describe('RC3 .nmea RMC date', () => {
  it('is the UTC date, not the local date of createdDate', () => {
    // 23:00 UTC on the 8th is already the 9th anywhere east of UTC+1.
    expect(rmc([[0, 23, 0, 0, 0]], new Date(Date.UTC(2026, 9, 8, 23, 0, 0)))).toEqual([
      ['230000.000', '081026'],
    ])
    expect(rmc([[0, 1, 0, 0, 0]], new Date(Date.UTC(2026, 9, 9, 1, 0, 0)))).toEqual([
      ['010000.000', '091026'],
    ])
  })

  it('rolls at UTC midnight, also into the next month', () => {
    const rows = [
      [0, 23, 59, 59, 900],
      [100, 0, 0, 0, 0],
      [200, 0, 0, 0, 100],
      [300, 23, 59, 59, 950],
      [400, 0, 0, 0, 200],
    ]
    expect(rmc(rows, new Date(Date.UTC(2026, 9, 31, 23, 59, 59))).map((r) => r[1])).toEqual([
      '311026',
      '011126',
      '011126',
      '311026',
      '011126',
    ])
  })

  it('picks the date nearest to createdDate on either side of midnight', () => {
    expect(rmc([[0, 23, 59, 50, 0]], new Date(Date.UTC(2026, 9, 9, 0, 0, 30)))[0][1]).toBe('081026')
    expect(rmc([[0, 0, 0, 10, 0]], new Date(Date.UTC(2026, 9, 8, 23, 59, 30)))[0][1]).toBe('091026')
  })

  it('back-dates a readback createdDate (.loga) by the data duration', () => {
    // Read back at 14:00 on the 9th after a 1 h log whose first fix is 01:30.
    const rows = [
      [0, 1, 30, 0, 0],
      [3_600_000, 2, 30, 0, 0],
    ]
    expect(rmc(rows, new Date(Date.UTC(2026, 9, 9, 14, 0, 0)), true).map((r) => r[1])).toEqual([
      '091026',
      '091026',
    ])
  })

  it('rolls the date for synthesized timestamps too', () => {
    const session = new LogSession(
      [ch('Time', [0, 2000]), ch('GPS_Lat', [24.8, 24.8]), ch('GPS_Lon', [121.2, 121.2])],
      { formatId: 'raceamp', createdDate: null, headerInfo: {} },
    )
    const out = new Rc3NmeaExporter().export(
      session,
      undefined,
      new Date(Date.UTC(2026, 9, 8, 23, 59, 59)),
    )
    const dates = out
      .split('\r\n')
      .filter((l) => l.startsWith('$GPRMC'))
      .map((l) => l.split(',')[9])
    expect(dates).toEqual(['081026', '091026'])
  })
})
