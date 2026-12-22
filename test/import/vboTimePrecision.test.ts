import { describe, it, expect } from 'vitest'
import { parseVbo } from '@/domain/import/vbo/parseVbo'

describe('VBO import — afternoon time precision', () => {
  it('computes elapsed time from the full-precision time column', () => {
    // At 23:59:59 Float32 can only step the HHMMSS.sss value by ~16 ms.
    const times = ['235958.001', '235958.011', '235958.021', '235958.031', '235959.999']
    const s = parseVbo(['[column names]', 'time', '[data]', ...times].join('\r\n'))
    expect(Array.from(s.get('Time')!.data)).toEqual([0, 10, 20, 30, 1998])
    expect(Array.from(s.get('GPS_UTC_ms')!.data)).toEqual([1, 11, 21, 31, 999])
  })
})
