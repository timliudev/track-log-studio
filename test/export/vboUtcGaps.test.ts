import { describe, it, expect } from 'vitest'
import { LogSession } from '@/domain/model/LogSession'
import type { Channel } from '@/domain/model/types'
import { convertToVbo } from '@/domain/export/vbo/VboExporter'

function ch(name: string, values: number[]): Channel {
  return { name, rawName: name, description: undefined, data: Float32Array.from(values) }
}

/** Rows are [timeMs, hh, mm, ss, ms]; returns the .vbo `time` column. */
function vboTimes(rows: number[][]): string[] {
  const names = ['Time', 'GPS_UTC_hh', 'GPS_UTC_mm', 'GPS_UTC_ss', 'GPS_UTC_ms']
  const session = new LogSession(
    names.map((n, c) => ch(n, rows.map((r) => r[c]))),
    { formatId: 'super2', createdDate: null, headerInfo: {} },
  )
  const ct = convertToVbo(session, 'x.loga', new Date('2026-01-01T00:00:00Z'))[0].content
  return ct
    .split('[data]')[1]
    .trim()
    .split(/\r?\n/)
    .map((l) => l.split(' ')[1])
}

describe('VBO export — rows without a GPS UTC fix (all-zero clock)', () => {
  it('continues from the last good UTC plus elapsed Time', () => {
    expect(
      vboTimes([
        [0, 9, 59, 59, 500],
        [500, 0, 0, 0, 0],
        [1000, 0, 0, 0, 0],
        [1500, 10, 11, 5, 0],
        [2000, 0, 0, 0, 0],
      ]),
    ).toEqual(['095959.500', '100000.000', '100000.500', '101105.000', '101105.500'])
  })

  it('back-fills leading rows from the first good UTC', () => {
    expect(
      vboTimes([
        [0, 0, 0, 0, 0],
        [250, 0, 0, 0, 0],
        [1000, 8, 0, 0, 500],
      ]),
    ).toEqual(['075959.500', '075959.750', '080000.500'])
  })

  it('wraps across midnight while filling', () => {
    expect(
      vboTimes([
        [0, 23, 59, 59, 0],
        [2000, 0, 0, 0, 0],
      ]),
    ).toEqual(['235959.000', '000001.000'])
    expect(
      vboTimes([
        [0, 0, 0, 0, 0],
        [2000, 0, 0, 1, 0],
      ]),
    ).toEqual(['235959.000', '000001.000'])
  })

  it('keeps a genuine midnight fix as 000000.000', () => {
    expect(
      vboTimes([
        [0, 23, 59, 59, 900],
        [125, 0, 0, 0, 0],
        [250, 0, 0, 0, 100],
      ]),
    ).toEqual(['235959.900', '000000.000', '000000.100'])
  })
})
