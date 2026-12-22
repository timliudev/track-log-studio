import { describe, it, expect } from 'vitest'
import { resolveClockTimezoneOffset, sessionStartAnchor } from '@/domain/analysis/startTime'
import { formatClock } from '@/domain/analysis/axisFormat'
import { LogSession } from '@/domain/model/LogSession'
import type { Channel, LogMeta } from '@/domain/model/types'

function ch(name: string, data: number[]): Channel {
  return { name, rawName: name, description: undefined, data: new Float32Array(data) }
}

function meta(createdDate: Date | null): LogMeta {
  return { formatId: 'superX', createdDate, headerInfo: {} }
}

describe('sessionStartAnchor', () => {
  it('retains the created-date instant when no GPS UTC', () => {
    // The +08:00 suffix makes this regression independent of the test host's
    // timezone: treating getFullYear()/getHours() as UTC would be eight hours
    // wrong, while getTime() retains the parsed instant.
    const created = new Date('2024-05-17T13:45:30.250+08:00')
    const session = new LogSession([ch('RPM', [1000, 2000, 3000])], meta(created))

    const anchor = sessionStartAnchor(session)
    expect(anchor).not.toBeNull()
    expect(anchor!.source).toBe('created')
    expect(anchor!.startUtcMs).toBe(created.getTime())
    expect(formatClock(anchor!.startUtcMs, resolveClockTimezoneOffset('auto', 480))).toBe('13:45:30')
  })

  it('uses the first finite GPS UTC fix, anchored to elapsed=0 via the Time channel', () => {
    const created = new Date(Date.UTC(2024, 4, 17, 12))
    // First fix at sample 1 (sample 0 is NaN), Time channel elapsed in ms.
    const session = new LogSession(
      [
        ch('Time', [0, 1000, 2000]),
        ch('GPS_UTC_hh', [NaN, 10, 10]),
        ch('GPS_UTC_mm', [NaN, 30, 30]),
        ch('GPS_UTC_ss', [NaN, 15, 16]),
      ],
      meta(created),
    )

    const anchor = sessionStartAnchor(session)
    expect(anchor).not.toBeNull()
    expect(anchor!.source).toBe('gpsUtc')
    // Fix instant at sample 1 = 10:30:15; subtract elapsed offset (1000-0 = 1000ms).
    const fixMs = Date.UTC(2024, 4, 17, 10, 30, 15, 0)
    expect(anchor!.startUtcMs).toBe(fixMs - 1000)
  })

  it('returns null with no created date and no GPS UTC', () => {
    const session = new LogSession([ch('RPM', [1000, 2000])], meta(null))
    expect(sessionStartAnchor(session)).toBeNull()
  })
})

describe('resolveClockTimezoneOffset', () => {
  it('uses the browser local offset for the app auto setting', () => {
    expect(resolveClockTimezoneOffset('auto', 480)).toBe(480)
  })

  it('keeps an explicit timezone override for both created and GPS anchors', () => {
    expect(resolveClockTimezoneOffset(-300, 480)).toBe(-300)
    expect(resolveClockTimezoneOffset(0, 480)).toBe(0)
  })

  it('falls back safely if a browser offset is unavailable', () => {
    expect(resolveClockTimezoneOffset('auto', NaN)).toBe(0)
  })
})

describe('sessionStartAnchor — createdDateIsEnd (B139)', () => {
  it('back-dates a readback created date by the data duration', () => {
    const created = new Date('2026-10-09T16:53:05+08:00')
    const session = new LogSession(
      [ch('Time', [0, 557484, 1114968]), ch('RPM', [1, 2, 3])],
      { ...meta(created), createdDateIsEnd: true },
    )
    const anchor = sessionStartAnchor(session)!
    expect(anchor.startUtcMs).toBe(created.getTime() - 1114968)
    expect(formatClock(anchor.startUtcMs, 480)).toBe('16:34:30')
  })

  it('uses a synthesized interval when there is no Time channel', () => {
    const created = new Date('2026-10-09T16:53:05+08:00')
    const session = new LogSession([ch('RPM', [1, 2, 3])], { ...meta(created), createdDateIsEnd: true })
    expect(sessionStartAnchor(session)!.startUtcMs).toBe(created.getTime() - 2 * 100)
  })
})

describe('sessionStartAnchor — placeholder UTC before the first fix', () => {
  /** rows of [elapsedMs, hh, mm, ss, ms]; created shortly after the rows' UTC time. */
  function anchorOf(rows: number[][], created: Date) {
    const col = (i: number) => rows.map((r) => r[i])
    const session = new LogSession(
      [
        ch('Time', col(0)),
        ch('GPS_UTC_hh', col(1)),
        ch('GPS_UTC_mm', col(2)),
        ch('GPS_UTC_ss', col(3)),
        ch('GPS_UTC_ms', col(4)),
      ],
      meta(created),
    )
    return sessionStartAnchor(session)!
  }
  const created = new Date(Date.UTC(2026, 0, 1, 8))

  it('skips the all-zero rows logged before the first fix', () => {
    const anchor = anchorOf(
      [
        [0, 0, 0, 0, 0],
        [1000, 0, 0, 0, 0],
        [2000, 6, 30, 2, 0],
      ],
      created,
    )
    expect(anchor.source).toBe('gpsUtc')
    expect(anchor.startUtcMs).toBe(Date.UTC(2026, 0, 1, 6, 30, 0))
  })

  it('falls back to the created date when the GPS never produced a clock', () => {
    const anchor = anchorOf(
      [
        [0, 0, 0, 0, 0],
        [1000, 0, 0, 0, 0],
      ],
      created,
    )
    expect(anchor.source).toBe('created')
    expect(anchor.startUtcMs).toBe(created.getTime())
  })

  it('keeps a genuine 00:00:00.000 that the clock runs on from', () => {
    const anchor = anchorOf(
      [
        [0, 0, 0, 0, 0],
        [50, 0, 0, 0, 0],
        [100, 0, 0, 0, 100],
      ],
      new Date(Date.UTC(2026, 0, 2, 0, 30)),
    )
    expect(anchor.source).toBe('gpsUtc')
    expect(anchor.startUtcMs).toBe(Date.UTC(2026, 0, 2))
  })

  it('treats a long zero run as placeholder even when the fix lands just after midnight', () => {
    const anchor = anchorOf(
      [
        [0, 0, 0, 0, 0],
        [30_000, 0, 0, 0, 0],
        [60_000, 0, 0, 0, 500],
      ],
      new Date(Date.UTC(2026, 0, 2, 0, 30)),
    )
    expect(anchor.startUtcMs).toBe(Date.UTC(2026, 0, 2, 0, 0, 0, 500) - 60_000)
  })
})

describe('sessionStartAnchor — UTC date of the GPS clock', () => {
  // Every date below is built with Date.UTC, so these hold in any host zone.
  function startOf(createdUtcMs: number, hh: number, mm: number, extra: Partial<LogMeta> = {}, elapsedMs = 0) {
    const session = new LogSession(
      [
        ch('Time', [0, elapsedMs]),
        ch('GPS_UTC_hh', [hh, NaN]),
        ch('GPS_UTC_mm', [mm, NaN]),
        ch('GPS_UTC_ss', [0, NaN]),
      ],
      { ...meta(new Date(createdUtcMs)), ...extra },
    )
    return new Date(sessionStartAnchor(session)!.startUtcMs).toISOString()
  }

  it('takes the previous UTC day for an early-morning ride east of Greenwich', () => {
    // 07:40 on 15 Mar in UTC+8 is 23:40 on 14 Mar UTC.
    expect(startOf(Date.UTC(2026, 2, 14, 23, 40), 23, 30)).toBe('2026-03-14T23:30:00.000Z')
  })

  it('takes the previous UTC day when the file is created just after UTC midnight', () => {
    expect(startOf(Date.UTC(2026, 2, 15, 0, 10), 23, 59)).toBe('2026-03-14T23:59:00.000Z')
  })

  it('takes the next UTC day when the fix lands just after UTC midnight', () => {
    expect(startOf(Date.UTC(2026, 2, 14, 23, 50), 0, 1)).toBe('2026-03-15T00:01:00.000Z')
  })

  it('judges a readback created date against the start it implies', () => {
    // 14 h recording read back at its end: the start, not the readback, is matched.
    const extra = { createdDateIsEnd: true }
    expect(startOf(Date.UTC(2026, 2, 15, 10), 20, 0, extra, 14 * 3_600_000)).toBe('2026-03-14T20:00:00.000Z')
  })
})
