import { describe, it, expect } from 'vitest'
import { LogSession } from '@/domain/model/LogSession'
import type { Channel } from '@/domain/model/types'
import { parseLoga } from '@/domain/parsing/LogaParser'
import { parseVbo } from '@/domain/import/vbo/parseVbo'
import { buildVboCatalog, buildVboDisplayMap, convertToVbo } from '@/domain/export/vbo/VboExporter'
import { convertToCsv } from '@/domain/export/csv/CsvExporter'
import { EXPORT_FORMATS } from '@/domain/export/registry'
import type { ChannelAliasTable } from '@/domain/raceChrono/channelAliases'
import { loadFixture } from '../fixtures'

function channel(name: string, data: number[], unit?: string): Channel {
  return { name, rawName: name, description: undefined, unit, data: new Float32Array(data) }
}

/** A small stand-in for a decoded .rcz session. */
function rczSession(): LogSession {
  return new LogSession(
    [
      channel('Time', [0, 100, 200], 'ms'),
      channel('GPS_Lat', [24.1, 24.2, 24.3], '°'),
      channel('GPS_Lon', [120.1, 120.2, 120.3], '°'),
      channel('rc_digital_1', [1800, 2500, 9000]),
      channel('rc_analog_5', [12.1, 12.5, 14.7]),
      channel('rc_analog_6', [64, 80, 98]),
      channel('rc_analog_13', [NaN, NaN, NaN]),
    ],
    { formatId: 'rcz', createdDate: new Date(Date.UTC(2026, 0, 1, 8, 0, 0)), headerInfo: {} },
  )
}

const ALIASES: ChannelAliasTable = {
  rc_digital_1: { name: 'Engine speed', unit: 'r/min' },
  rc_analog_5: { name: 'Batt [V]: main', unit: 'V' },
  rc_analog_6: { name: '', unit: '°C' },
  rc_analog_13: { name: 'Spare', unit: '' },
}
// The table is stored cleaned (brackets already replaced); mirror that.
const CLEAN: ChannelAliasTable = { ...ALIASES, rc_analog_5: { name: 'Batt (V): main', unit: 'V' } }

const sectionLines = (vbo: string, section: string): string[] => {
  const lines = vbo.split('\r\n')
  const from = lines.indexOf(section) + 1
  const to = lines.indexOf('', from)
  return lines.slice(from, to === -1 ? undefined : to)
}

describe('F7 — VBO export with channel aliases', () => {
  const artifacts = convertToVbo(rczSession(), 'x.rcz', undefined, undefined, CLEAN)
  const [ct, rc, csv] = artifacts.map((a) => a.content)

  it('uses aliases and unit labels for the _ct column names', () => {
    expect(sectionLines(ct, '[header]').slice(7)).toEqual(['Engine speed', 'Batt (V): main', 'rc_analog_6'])
    expect(sectionLines(ct, '[column names]')[0].split(' ').slice(7)).toEqual([
      'Engine_speed',
      'Batt_(V):_main',
      'rc_analog_6',
    ])
    // rc_digital_1 is the fixed RPM slot: its unit stays the real one.
    expect(sectionLines(ct, '[channel units]').slice(7)).toEqual(['rpm', 'V', '°C'])
  })

  it('keeps RaceChrono identifiers in _rc and only changes unit labels', () => {
    expect(sectionLines(rc, '[header]').slice(7)).toEqual(['rc_rpm', 'rc_analog_5', 'rc_analog_6'])
    expect(sectionLines(rc, '[column names]')[0].split(' ').slice(7)).toEqual(['rc_rpm', 'rc_analog_5', 'rc_analog_6'])
    expect(sectionLines(rc, '[channel units]').slice(7)).toEqual(['rpm', 'V', '°C'])
    // The embedded channel map names each identifier; ':' cannot fake a key.
    expect(rc).toContain('  Batt (V); main | Analog 5 | rc_analog_5 | V')
  })

  it('leaves data rows untouched (no scaling)', () => {
    const plain = convertToVbo(rczSession(), 'x.rcz')
    for (const [i, content] of [ct, rc].entries()) {
      expect(content.split('[data]')[1]).toBe(plain[i].content.split('[data]')[1])
    }
  })

  it('lists raw name, alias and skipped channels in _channels.csv', () => {
    expect(csv).toContain('rc_analog_5,,Batt (V): main,Analog 5,rc_analog_5,V,直通')
    expect(csv).toContain('rc_analog_13,,Spare,Spare,—,,已略過(整條無資料)')
  })

  it('round-trips the alias names through the .vbo importer', () => {
    const back = parseVbo(ct)
    expect(back.get('Engine speed')?.data[2]).toBe(9000)
    expect(back.get('Batt (V): main')?.unit).toBe('V')
    expect(back.meta.exportMetadata).toEqual({})
  })

  it('does not move slots or change classification', () => {
    const slots = (a: ChannelAliasTable) =>
      buildVboCatalog(rczSession(), a).channels.map((c) => [c.ctTitle, c.rcName, c.kind])
    expect(slots(CLEAN)).toEqual(slots({}))
  })

  it('shows alias and raw name in the preview map', () => {
    const row = buildVboDisplayMap(rczSession(), CLEAN).find((r) => r.rcId === 'rc_analog_5')
    expect(row).toMatchObject({ ecu: 'Batt (V): main', description: 'rc_analog_5', unit: 'V' })
  })

  it('splits no column even for an alias full of separators', () => {
    const [nasty] = convertToVbo(rczSession(), 'x.rcz', undefined, undefined, {
      rc_analog_5: { name: 'A / B . C', unit: '' },
      rc_analog_6: { name: 'A - B _ C', unit: '' },
    })
    const tokens = sectionLines(nasty.content, '[column names]')[0].split(' ')
    expect(tokens).toHaveLength(sectionLines(nasty.content, '[header]').length)
    expect(new Set(tokens).size).toBe(tokens.length)
  })
})

describe('F7 — CSV export with channel aliases', () => {
  it('renames and de-duplicates header cells only', () => {
    const [aliased] = convertToCsv(rczSession(), undefined, {
      rc_analog_5: { name: '=Volt,1', unit: 'V' },
      rc_analog_6: { name: 'GPS_Speed', unit: '' },
    })
    const [plain] = convertToCsv(rczSession())
    const [header, ...rows] = aliased.content.split('\n')
    expect(header).toBe(`Time,GPS_Lat,GPS_Lon,GPS_Speed,rc_digital_1,"'=Volt,1",GPS_Speed_2,rc_analog_13`)
    expect(rows).toEqual(plain.content.split('\n').slice(1))
  })
})

describe('F7 — an empty table changes nothing', () => {
  const now = new Date(Date.UTC(2026, 0, 2))
  const sessions: Array<[string, () => LogSession]> = [
    ['rcz-like', rczSession],
    ['vbo.loga', () => parseLoga(loadFixture('vbo.loga'))],
  ]
  /** A table that names only channels the session does not have. */
  const UNRELATED: ChannelAliasTable = { rc_analog_99: { name: 'Nothing', unit: 'V' } }

  it.each(sessions)('%s: every format is byte-identical', (_name, make) => {
    for (const format of EXPORT_FORMATS) {
      const base = format.exportSession(make(), 'x.loga', { now })
      expect(format.exportSession(make(), 'x.loga', { now, channelAliases: {} })).toEqual(base)
      expect(format.exportSession(make(), 'x.loga', { now, channelAliases: UNRELATED })).toEqual(base)
    }
  })

  it('still matches the golden .vbo fixtures with an explicit empty table', () => {
    const artifacts = convertToVbo(parseLoga(loadFixture('vbo.loga')), 'vbo.loga', undefined, undefined, {})
    const golden = convertToVbo(parseLoga(loadFixture('vbo.loga')), 'vbo.loga')
    expect(artifacts).toEqual(golden)
    const names = sectionLines(artifacts[0].content, '[column names]')[0]
    expect(names).toBe(sectionLines(loadFixture('vbo.expected_ct.vbo'), '[column names]')[0])
  })
})
