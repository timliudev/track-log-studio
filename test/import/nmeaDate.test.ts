import { describe, it, expect } from 'vitest'
import { nmeaToSession } from '@/domain/import/nmea/nmeaToSession'
import { convertToVbo } from '@/domain/export/vbo/VboExporter'
import { Rc3NmeaExporter } from '@/domain/export/rc3Nmea/Rc3NmeaExporter'
import { nmeaChecksum } from '@/domain/export/nmeaChecksum'

function rmc(time: string, date: string): string {
  const body = `GPRMC,${time},A,2450.5554,N,12112.0367,E,30.78,24.1,${date},,,A`
  return `$${body}*${nmeaChecksum(body)}`
}

const TEXT = [rmc('235959.500', '081026'), rmc('000000.500', '091026')].join('\r\n')

describe('NMEA import keeps the recorded date and time of day', () => {
  it('derives createdDate from the first RMC date and time (UTC instant)', () => {
    expect(nmeaToSession(TEXT).meta.createdDate?.toISOString()).toBe('2026-10-08T23:59:59.500Z')
  })

  it('exposes the UTC clock as GPS_UTC_* channels', () => {
    const s = nmeaToSession(TEXT)
    const row = (i: number) =>
      ['GPS_UTC_hh', 'GPS_UTC_mm', 'GPS_UTC_ss', 'GPS_UTC_ms'].map((n) => s.get(n)!.data[i])
    expect(row(0)).toEqual([23, 59, 59, 500])
    expect(row(1)).toEqual([0, 0, 0, 500])
  })

  it('carries them into .vbo instead of the export time', () => {
    const vbo = convertToVbo(nmeaToSession(TEXT), 'x.nmea', new Date('2030-01-01T12:00:00Z'))[0]
      .content
    expect(vbo).toContain('File created on 08/10/2026 at 23:59:59')
    const time = vbo
      .split('[data]')[1]
      .trim()
      .split(/\r?\n/)
      .map((l) => l.split(' ')[1])
    expect(time).toEqual(['235959.500', '000000.500'])
  })

  it('keeps date and time through .nmea re-export', () => {
    const out = new Rc3NmeaExporter().export(
      nmeaToSession(TEXT),
      undefined,
      new Date('2030-01-01T12:00:00Z'),
    )
    const fields = out
      .split('\r\n')
      .filter((l) => l.startsWith('$GPRMC'))
      .map((l) => l.split(','))
      .map((f) => [f[1], f[9]])
    expect(fields).toEqual([
      ['235959.500', '081026'],
      ['000000.500', '091026'],
    ])
  })

  it('leaves createdDate null for the 010100 no-date placeholder or an empty date', () => {
    expect(nmeaToSession(rmc('120000.000', '010100')).meta.createdDate).toBeNull()
    expect(nmeaToSession(rmc('120000.000', '')).meta.createdDate).toBeNull()
  })

  it('takes the first RMC that has a valid date, back to the first sample', () => {
    const s = nmeaToSession([rmc('120000.000', ''), rmc('120002.000', '091026')].join('\r\n'))
    expect(s.meta.createdDate?.toISOString()).toBe('2026-10-09T12:00:00.000Z')
  })
})
