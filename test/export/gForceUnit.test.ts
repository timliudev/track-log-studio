import { describe, it, expect } from 'vitest'
import { LogSession } from '@/domain/model/LogSession'
import type { Channel } from '@/domain/model/types'
import { convertToVbo } from '@/domain/export/vbo/VboExporter'
import { parseVbo } from '@/domain/import/vbo/parseVbo'
import { Rc3NmeaExporter } from '@/domain/export/rc3Nmea/Rc3NmeaExporter'

function ch(name: string, values: number[], unit?: string): Channel {
  return { name, rawName: name, description: undefined, unit, data: Float32Array.from(values) }
}

function session(unit?: string, scale = 1): LogSession {
  return new LogSession(
    [
      ch('Time', [0, 100]),
      ch('TC_Xforce', [-176 * scale, 250 * scale], unit),
      ch('TC_Yforce', [500 * scale, 500 * scale], unit),
      ch('TC_Zforce', [1010 * scale, 990 * scale], unit),
    ],
    { formatId: 'super2', createdDate: null, headerInfo: {} },
  )
}

/** xacc,yacc,zacc of the first $RC3 sentence. */
function rc3Acc(s: LogSession): string[] {
  const line = new Rc3NmeaExporter().export(s).split('\r\n').find((l) => l.startsWith('$RC3'))!
  return line.split(',').slice(3, 6)
}

describe('TC_X/Y/Zforce already in g is not divided by 1000 again', () => {
  it('keeps the values across _ct.vbo re-import and re-export (vbo)', () => {
    const once = parseVbo(convertToVbo(session(), 'x.loga')[0].content)
    expect(once.get('TC_Xforce')!.unit).toBe('g')
    expect(once.get('TC_Xforce')!.data[0]).toBeCloseTo(-0.176, 4)
    const twice = parseVbo(convertToVbo(once, 'y.vbo')[0].content)
    expect(twice.get('TC_Xforce')!.data[0]).toBeCloseTo(-0.176, 4)
    expect(twice.get('TC_Zforce')!.data[0]).toBeCloseTo(1.01, 4)
    expect(twice.get('TC_Zforce')!.unit).toBe('g')
  })

  it('writes the same RC3 accelerations from g and from milli-g sources', () => {
    expect(rc3Acc(session())).toEqual(['-0.176', '0.500', '1.010'])
    expect(rc3Acc(session('g', 0.001))).toEqual(['-0.176', '0.500', '1.010'])
    expect(rc3Acc(session('G', 0.001))).toEqual(['-0.176', '0.500', '1.010'])
  })
})
