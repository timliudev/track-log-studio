import { describe, it, expect } from 'vitest'
import {
  MAX_ALIAS_ENTRIES,
  MAX_ALIAS_NAME_LENGTH,
  MAX_ALIAS_PRESETS,
  aliasUnit,
  aliasableChannelRanges,
  cleanAliasName,
  defaultAliasState,
  hasAliasData,
  isAliasableChannel,
  resolveAliasLabels,
  sanitizeAliasState,
  sanitizeAliasTable,
  toVboTitle,
  toVboToken,
  type ChannelAliasTable,
} from '@/domain/raceChrono/channelAliases'

const table = (entries: Record<string, string>): ChannelAliasTable =>
  Object.fromEntries(Object.entries(entries).map(([k, name]) => [k, { name, unit: '' }]))

describe('isAliasableChannel', () => {
  it('accepts only RC3 analog/digital names, including collision suffixes', () => {
    for (const n of ['rc_analog_1', 'rc_analog_15', 'rc_digital_2', 'rc_analog_5_dev300', 'rc_analog_5_dev300_20007']) {
      expect(isAliasableChannel(n), n).toBe(true)
    }
    for (const n of ['rc_x_acc', 'rc_rpm', 'RPM', 'GPS_Speed', 'rc_analog_', 'rc_analog_1x', '__proto__', 'Time']) {
      expect(isAliasableChannel(n), n).toBe(false)
    }
  })
})

describe('cleaning and VBO forms', () => {
  it('strips control characters and brackets and caps the length', () => {
    expect(cleanAliasName('  [data]\r\nWater\tTemp\u0000 ')).toBe('(data) Water Temp')
    expect(cleanAliasName('x'.repeat(200))).toHaveLength(MAX_ALIAS_NAME_LENGTH)
    expect(cleanAliasName(42)).toBe('')
    expect(cleanAliasName('   ')).toBe('')
  })

  it('leaves no markup for the HTML chart tooltips', () => {
    expect(cleanAliasName('<img src=x onerror=a()>')).toBe('‹img src=x onerror=a()›')
    expect(sanitizeAliasTable({ rc_analog_1: { unit: '<b>' } }).rc_analog_1.unit).toBe('‹b›')
  })

  it('makes a header title and a space-free column token', () => {
    expect(toVboTitle('A/F ratio')).toBe('A-F ratio')
    expect(toVboToken('A/F ratio 2.5')).toBe('A-F_ratio_2_5')
    expect(toVboToken('水溫　前')).toBe('水溫_前')
  })
})

describe('resolveAliasLabels', () => {
  const names = ['Time', 'rc_analog_1', 'rc_analog_2', 'rc_analog_10', 'RPM']

  it('is empty for an empty table or a unit-only entry', () => {
    expect(resolveAliasLabels({}, names).size).toBe(0)
    expect(resolveAliasLabels({ rc_analog_1: { name: '', unit: 'V' } }, names).size).toBe(0)
  })

  it('suffixes duplicates deterministically in natural channel order', () => {
    const labels = resolveAliasLabels(
      table({ rc_analog_10: 'Temp', rc_analog_2: 'temp', rc_analog_1: 'Temp' }),
      names,
    )
    expect(labels.get('rc_analog_1')).toBe('Temp')
    expect(labels.get('rc_analog_2')).toBe('temp_2')
    expect(labels.get('rc_analog_10')).toBe('Temp_3')
  })

  it('never collides with another channel, a standard column, or a same-token alias', () => {
    const labels = resolveAliasLabels(
      table({ rc_analog_1: 'RPM', rc_analog_2: 'velocity', rc_analog_10: 'rc_analog_1' }),
      names,
    )
    expect(labels.get('rc_analog_1')).toBe('RPM_2')
    expect(labels.get('rc_analog_2')).toBe('velocity_2')
    expect(labels.get('rc_analog_10')).toBe('rc_analog_1_2')
    const tokens = resolveAliasLabels(table({ rc_analog_1: 'Oil temp', rc_analog_2: 'Oil_temp' }), names)
    expect(toVboToken(tokens.get('rc_analog_2')!)).not.toBe(toVboToken(tokens.get('rc_analog_1')!))
  })

  it('lets a channel keep its own name, and serves present channels first', () => {
    expect(resolveAliasLabels(table({ rc_analog_1: 'RC_Analog_1' }), names).get('rc_analog_1')).toBe('RC_Analog_1')
    const labels = resolveAliasLabels(table({ rc_analog_3: 'Volt', rc_analog_10: 'Volt' }), names)
    expect(labels.get('rc_analog_10')).toBe('Volt')
  })
})

describe('aliasUnit', () => {
  it('prefers the user label and otherwise keeps the source unit', () => {
    const t: ChannelAliasTable = { rc_analog_1: { name: '', unit: 'V' } }
    expect(aliasUnit(t, 'rc_analog_1', 'raw')).toBe('V')
    expect(aliasUnit(t, 'rc_analog_2', 'raw')).toBe('raw')
    expect(aliasUnit(t, 'rc_analog_2', undefined)).toBeUndefined()
    expect(aliasUnit({}, 'constructor', undefined)).toBeUndefined()
  })
})

describe('sanitizers', () => {
  it('drops malformed entries instead of throwing', () => {
    expect(sanitizeAliasTable(null)).toEqual({})
    expect(sanitizeAliasTable([1])).toEqual({})
    expect(
      sanitizeAliasTable({
        rc_analog_1: { name: ' Water ', unit: '°C', extra: 1 },
        rc_analog_2: { name: '', unit: '' },
        rc_analog_3: 'Water',
        rc_analog_4: null,
        RPM: { name: 'nope' },
        rc_analog_5: { name: 7, unit: 'V' },
      }),
    ).toEqual({ rc_analog_1: { name: 'Water', unit: '°C' }, rc_analog_5: { name: '', unit: 'V' } })
  })

  it('caps the number of entries and presets', () => {
    const many = Object.fromEntries(
      Array.from({ length: MAX_ALIAS_ENTRIES + 20 }, (_, i) => [`rc_analog_${i}`, { name: `n${i}` }]),
    )
    expect(Object.keys(sanitizeAliasTable(many))).toHaveLength(MAX_ALIAS_ENTRIES)
    const presets = Array.from({ length: MAX_ALIAS_PRESETS + 5 }, (_, i) => ({ id: `p${i}`, name: '', aliases: {} }))
    expect(sanitizeAliasState({ presets }).presets).toHaveLength(MAX_ALIAS_PRESETS)
  })

  it('always returns a usable state', () => {
    for (const bad of [undefined, null, 5, 'x', [], {}, { presets: 'x' }, { presets: [null, { id: 3 }] }]) {
      expect(sanitizeAliasState(bad)).toEqual(defaultAliasState())
    }
    const state = sanitizeAliasState({
      activeId: 'gone',
      presets: [{ id: 'a', name: 'Bike' }, { id: 'a', name: 'dup' }, { id: 'b', name: 'Car', aliases: 3 }],
    })
    expect(state.presets.map((p) => p.name)).toEqual(['Bike', 'Car'])
    expect(state.activeId).toBe('a')
    expect(hasAliasData(state)).toBe(true)
    expect(hasAliasData(defaultAliasState())).toBe(false)
  })
})

describe('aliasableChannelRanges', () => {
  it('reports min/max across sessions, null when there is no data', () => {
    const s = (channels: Array<[string, number[]]>) => ({
      channels: channels.map(([name, data]) => ({ name, data: new Float32Array(data) })),
    })
    expect(
      aliasableChannelRanges([
        s([['rc_analog_10', [NaN, NaN]], ['rc_analog_2', [3, NaN, -1]], ['RPM', [9]]]),
        s([['rc_analog_2', [7]]]),
      ]),
    ).toEqual([
      { name: 'rc_analog_2', min: -1, max: 7 },
      { name: 'rc_analog_10', min: null, max: null },
    ])
  })
})
