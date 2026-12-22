// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { mount } from '@vue/test-utils'
import { createI18n } from 'vue-i18n'
import ChannelAliasPanel from '@/features/converter/ChannelAliasPanel.vue'
import CurrentValuesPanel from '@/features/analyzer/CurrentValuesPanel.vue'
import SearchableSelect from '@/components/SearchableSelect.vue'
import { useChannelAliasStore } from '@/stores/channelAliasStore'
import { useFileStore } from '@/stores/fileStore'
import { LogSession } from '@/domain/model/LogSession'
import zhHant from '@/i18n/locales/zh-Hant'
import en from '@/i18n/locales/en'

beforeEach(() => {
  const storage = new Map<string, string>()
  vi.stubGlobal('localStorage', {
    getItem: (k: string) => storage.get(k) ?? null,
    setItem: (k: string, v: string) => void storage.set(k, v),
    removeItem: (k: string) => void storage.delete(k),
  })
  setActivePinia(createPinia())
})
afterEach(() => vi.unstubAllGlobals())

const channel = (name: string, data: number[]) => ({
  name,
  rawName: name,
  description: undefined,
  data: new Float32Array(data),
})

function load(names: Array<[string, number[]]>): LogSession {
  const session = new LogSession(
    names.map(([n, d]) => channel(n, d)),
    { formatId: 'rcz', createdDate: null, headerInfo: {} },
  )
  const files = useFileStore()
  files.completeImport(files.beginImport(new File([], 'ride.rcz')), session)
  return session
}

const i18n = () =>
  createI18n({ legacy: false, locale: 'zh-Hant', fallbackLocale: 'en', messages: { 'zh-Hant': zhHant, en } })

const mountPanel = () => mount(ChannelAliasPanel, { global: { plugins: [i18n()] } })

describe('ChannelAliasPanel', () => {
  it('renders nothing when no loaded file has RC3 analog/digital channels', () => {
    load([['Time', [0, 1]], ['RPM', [1, 2]]])
    expect(mountPanel().find('details').exists()).toBe(false)
  })

  it('lists each channel with its observed range', () => {
    load([['Time', [0, 1]], ['rc_analog_5', [0.5, 14.7]], ['rc_analog_13', [NaN, NaN]]])
    const rows = mountPanel().findAll('.row')
    expect(rows.map((r) => r.attributes('data-channel'))).toEqual(['rc_analog_5', 'rc_analog_13'])
    expect(rows[0].text()).toContain('0.50 – 14.7')
    expect(rows[1].text()).toContain('無資料')
  })

  it('saves a name and unit, and reports a duplicate', async () => {
    load([['rc_analog_1', [1]], ['rc_analog_2', [2]]])
    const wrapper = mountPanel()
    const store = useChannelAliasStore()
    await wrapper.get('[name="alias-name-rc_analog_1"]').setValue(' Temp ')
    await wrapper.get('[name="alias-unit-rc_analog_1"]').setValue('°C')
    await wrapper.get('[name="alias-name-rc_analog_2"]').setValue('Temp')
    expect(store.aliases.rc_analog_1).toEqual({ name: 'Temp', unit: '°C' })
    expect((wrapper.get('[name="alias-name-rc_analog_1"]').element as HTMLInputElement).value).toBe('Temp')
    expect(wrapper.get('[data-channel="rc_analog_2"] .duplicate').text()).toContain('Temp_2')
  })

  it('creates, renames, switches and deletes presets (confirming when names would be lost)', async () => {
    load([['rc_analog_1', [1]]])
    const wrapper = mountPanel()
    const store = useChannelAliasStore()
    await wrapper.get('[name="alias-name-rc_analog_1"]').setValue('Temp')
    await wrapper.get('[name="alias-preset-name"]').setValue('Bike')
    await wrapper.get('.new-preset').trigger('click')
    expect(store.activePreset.id).toBe('p2')
    expect((wrapper.get('[name="alias-name-rc_analog_1"]').element as HTMLInputElement).value).toBe('')

    await wrapper.get('[name="alias-preset"]').setValue('p1')
    const confirm = vi.fn(() => false)
    vi.stubGlobal('confirm', confirm)
    window.confirm = confirm
    await wrapper.get('.delete-preset').trigger('click')
    expect(confirm).toHaveBeenCalledOnce()
    expect(store.presets).toHaveLength(2)
    confirm.mockReturnValue(true)
    await wrapper.get('.delete-preset').trigger('click')
    expect(store.presets.map((p) => p.id)).toEqual(['p2'])
  })

  it('shows the alias in the current-values card and the channel picker', async () => {
    const session = load([['Time', [0, 1000]], ['rc_analog_5', [12, 13]]])
    const store = useChannelAliasStore()
    store.setAlias('rc_analog_5', { name: 'Battery', unit: 'V' })

    const values = mount(CurrentValuesPanel, {
      props: { session, cursorIdx: 1 },
      global: { plugins: [i18n()] },
    })
    const cell = values.findAll('.value-cell').find((c) => c.text().includes('Battery'))!
    expect(cell.find('.value-unit').text()).toBe('V')

    const select = mount(SearchableSelect, {
      props: { modelValue: 'rc_analog_5', options: [store.optionFor({ name: 'rc_analog_5' })] },
      global: { plugins: [i18n()] },
    })
    expect(select.get('.ss-value').text()).toBe('Battery')
    await select.get('.ss-trigger').trigger('click')
    await select.get('.ss-option.is-active').trigger('click')
    expect(select.emitted('update:modelValue')).toEqual([['rc_analog_5']])
  })
})
