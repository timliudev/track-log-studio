import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { nextTick } from 'vue'
import { useChannelAliasStore } from '@/stores/channelAliasStore'
import { useConverterStore } from '@/stores/converterStore'
import { useFileStore } from '@/stores/fileStore'
import { LogSession } from '@/domain/model/LogSession'

const KEY = 'tracklogstudio.channelAliases.v1'
let storage: Map<string, string>

beforeEach(() => {
  storage = new Map()
  vi.stubGlobal('localStorage', {
    getItem: (k: string) => storage.get(k) ?? null,
    setItem: (k: string, v: string) => void storage.set(k, v),
  })
  setActivePinia(createPinia())
})
afterEach(() => vi.unstubAllGlobals())

function loadFile(): void {
  const ch = (name: string, data: number[]) => ({
    name,
    rawName: name,
    description: undefined,
    data: new Float32Array(data),
  })
  const files = useFileStore()
  const id = files.beginImport(new File([], 'ride.rcz'))
  files.completeImport(
    id,
    new LogSession([ch('Time', [0, 100]), ch('rc_analog_5', [12, 14])], {
      formatId: 'rcz',
      createdDate: null,
      headerInfo: {},
    }),
  )
}

describe('channelAliasStore', () => {
  it('starts with one blank preset and writes nothing until changed', () => {
    const store = useChannelAliasStore()
    expect(store.presets).toEqual([{ id: 'p1', name: '', aliases: {} }])
    expect(store.labelFor('rc_analog_5')).toBe('rc_analog_5')
    expect(store.optionFor({ name: 'rc_analog_5' })).toEqual({ name: 'rc_analog_5', description: undefined })
    expect(storage.has(KEY)).toBe(false)
  })

  it('persists names, switches presets and remembers the active one', async () => {
    const store = useChannelAliasStore()
    store.setAlias('rc_analog_5', { name: ' Battery ' })
    store.setAlias('rc_analog_5', { unit: 'V' })
    store.renamePreset('Bike')
    store.createPreset()
    store.setAlias('rc_analog_5', { name: 'Coolant' })
    expect(store.labelFor('rc_analog_5')).toBe('Coolant')
    store.selectPreset('p1')
    expect(store.labelFor('rc_analog_5')).toBe('Battery')
    expect(store.unitFor('rc_analog_5', 'raw')).toBe('V')
    store.selectPreset('p2')
    await nextTick()

    setActivePinia(createPinia())
    const reloaded = useChannelAliasStore()
    expect(reloaded.activePreset.id).toBe('p2')
    expect(reloaded.presets.map((p) => p.name)).toEqual(['Bike', ''])
  })

  it('drops an entry cleared in both fields, and keeps one preset after deleting the last', () => {
    const store = useChannelAliasStore()
    store.setAlias('rc_analog_5', { name: 'Battery' })
    store.setAlias('rc_analog_5', { name: '  ' })
    expect(store.aliases).toEqual({})
    store.setAlias('RPM', { name: 'not aliasable' })
    expect(store.aliases).toEqual({})
    store.renamePreset('Only')
    store.deletePreset()
    expect(store.presets).toEqual([{ id: 'p1', name: '', aliases: {} }])
  })

  it('ignores a corrupted persisted blob', () => {
    storage.set(KEY, '{not json')
    expect(useChannelAliasStore().presets).toHaveLength(1)
    storage.set(KEY, JSON.stringify({ presets: 5 }))
    setActivePinia(createPinia())
    expect(useChannelAliasStore().presets).toHaveLength(1)
  })

  it('reaches the converter preview and export without renaming parsed channels', () => {
    loadFile()
    const store = useChannelAliasStore()
    const converter = useConverterStore()
    store.setAlias('rc_analog_5', { name: 'Battery', unit: 'V' })

    expect(converter.vboChannelMap.find((r) => r.rcId === 'rc_analog_5')?.ecu).toBe('Battery')
    converter.setOutputFormat('csv')
    expect(converter.convertAll()[0].content).toMatch(/^Time,GPS_Lat,GPS_Lon,GPS_Speed,Battery,/)
    expect(converter.availableChannels.map((c) => c.name)).toContain('rc_analog_5')
    expect(useFileStore().readySessions[0].get('rc_analog_5')).toBeDefined()
    expect(store.optionFor({ name: 'rc_analog_5' })).toEqual({
      name: 'Battery',
      value: 'rc_analog_5',
      description: 'rc_analog_5',
    })
  })
})
