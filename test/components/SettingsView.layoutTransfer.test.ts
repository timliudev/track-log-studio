// @vitest-environment happy-dom
// "Include dashboard layout" has to carry which charts exist, what they plot
// and which cards are shown, not only the card positions.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { createI18n } from 'vue-i18n'
import SettingsView from '@/features/settings/SettingsView.vue'
import zhHant from '@/i18n/locales/zh-Hant'

const CHARTS_KEY = 'tracklogstudio.analyzerCharts.v1'
const VISIBILITY_KEY = 'tracklogstudio.cardVisibility.v1'

const charts = [
  { kind: 'timeseries', id: 1, channels: ['RPM'] },
  {
    kind: 'scatter', id: 2, xChannel: 'a', yChannel: 'b',
    equalAspect: false, colorChannel: null, includeOutliers: false,
  },
]
const visibility = { shown: ['chart-2'], hidden: ['gear'] }

const stored = new Map<string, string>()

beforeEach(() => {
  stored.clear()
  setActivePinia(createPinia())
  vi.stubGlobal('localStorage', {
    getItem: (k: string) => stored.get(k) ?? null,
    setItem: (k: string, v: string) => void stored.set(k, v),
    removeItem: (k: string) => void stored.delete(k),
  })
  vi.stubGlobal('confirm', () => true)
})
afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

function mountSettings() {
  return mount(SettingsView, {
    global: {
      plugins: [createI18n({ legacy: false, locale: 'zh-Hant', messages: { 'zh-Hant': zhHant } })],
      directives: { tooltip: () => undefined },
    },
  })
}

async function exportJson(): Promise<string> {
  let blob: Blob | undefined
  vi.spyOn(URL, 'createObjectURL').mockImplementation((b) => {
    blob = b as Blob
    return 'blob:x'
  })
  const wrapper = mountSettings()
  const button = wrapper.findAll('button').find((b) => b.text() === zhHant.settings.transfer.exportButton)!
  await button.trigger('click')
  wrapper.unmount()
  return blob!.text()
}

async function importJson(json: string): Promise<void> {
  vi.useFakeTimers() // the import schedules a page reload
  const wrapper = mountSettings()
  const input = wrapper.get('input[type="file"]')
  Object.defineProperty(input.element, 'files', {
    configurable: true,
    value: [new File([json], 'settings.json')],
  })
  await input.trigger('change')
  await flushPromises()
  await vi.waitFor(() => expect(stored.has('tracklogstudio.dashboardLayout.v1')).toBe(true))
  wrapper.unmount()
}

describe('settings transfer of the dashboard layout', () => {
  it('restores chart configs and card visibility on another device', async () => {
    stored.set(CHARTS_KEY, JSON.stringify(charts))
    stored.set(VISIBILITY_KEY, JSON.stringify(visibility))
    const json = await exportJson()
    stored.clear()

    await importJson(json)

    expect(JSON.parse(stored.get(CHARTS_KEY)!)).toEqual(charts)
    expect(JSON.parse(stored.get(VISIBILITY_KEY)!)).toEqual(visibility)
  })

  it('leaves charts and visibility alone for a bundle exported without them', async () => {
    const json = JSON.stringify({ layout: { dashboardLayout: [], layoutLocked: true } })
    stored.set(CHARTS_KEY, JSON.stringify(charts))
    stored.set(VISIBILITY_KEY, JSON.stringify(visibility))

    await importJson(json)

    expect(JSON.parse(stored.get(CHARTS_KEY)!)).toEqual(charts)
    expect(JSON.parse(stored.get(VISIBILITY_KEY)!)).toEqual(visibility)
  })
})
