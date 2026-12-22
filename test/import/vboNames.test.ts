import { describe, it, expect } from 'vitest'
import { parseVbo } from '@/domain/import/vbo/parseVbo'

function vbo(columns: string[], row: string[]): string {
  return [
    '[header]',
    ...columns,
    '[column names]',
    columns.join(' '),
    '[data]',
    row.join(' '),
  ].join('\r\n')
}

describe('VBO import — unique channel names', () => {
  it('keeps GPS_Course for the heading column and suffixes the extra one', () => {
    const s = parseVbo(vbo(['time', 'heading', 'GPS_Course'], ['120000.000', '10', '20']))
    const names = s.channels.map((c) => c.name)
    expect(new Set(names).size).toBe(names.length)
    expect(s.get('GPS_Course')!.data[0]).toBe(10)
    expect(s.get('GPS_Course_2')!.data[0]).toBe(20)
  })

  it('never takes a name another column already has', () => {
    const s = parseVbo(vbo(['A', 'A', 'A_2', 'A'], ['1', '2', '3', '4']))
    expect(s.channels.map((c) => [c.name, c.data[0]])).toEqual([
      ['A', 1],
      ['A_3', 2],
      ['A_2', 3],
      ['A_4', 4],
    ])
  })
})
