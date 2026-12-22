import { describe, it, expect } from 'vitest'
import { nmeaToSession } from '@/domain/import/nmea/nmeaToSession'
import { nmeaChecksum } from '@/domain/export/nmeaChecksum'

function rmc(time: string, date = '010226'): string {
  const body = `GPRMC,${time},A,2450.5554,N,12112.0367,E,30.78,24.1,${date},,,A`
  return `$${body}*${nmeaChecksum(body)}`
}

function times(...t: string[]): number[] {
  return Array.from(nmeaToSession(t.map((x) => rmc(x)).join('\r\n')).get('Time')!.data)
}

describe('NMEA import across UTC midnight', () => {
  it('keeps elapsed time increasing', () => {
    expect(times('235959.000', '235959.500', '000000.000', '000000.500')).toEqual([0, 500, 1000, 1500])
  })

  it('does not treat a small out-of-order sentence as a rollover', () => {
    expect(times('120000.000', '120001.000', '120000.500', '120001.500')).toEqual([0, 1000, 500, 1500])
  })

  it('places a late pre-midnight sentence back on the previous day', () => {
    expect(times('235959.000', '000000.200', '235959.900', '000000.400')).toEqual([0, 1200, 900, 1400])
  })

  it('leaves a long forward gap within one day alone', () => {
    expect(times('010000.000', '140000.000')).toEqual([0, 13 * 3_600_000])
  })
})
