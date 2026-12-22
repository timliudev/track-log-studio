// @vitest-environment happy-dom
// An offset is only meaningful for the pair it was aligned on. Keeping it
// after either side changes would let Merge produce misaligned data silently.
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount, type DOMWrapper } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { createI18n } from 'vue-i18n'
import SessionMergePanel from '@/features/analyzer/SessionMergePanel.vue'
import { useFileStore } from '@/stores/fileStore'
import { LogSession } from '@/domain/model/LogSession'
import type { Channel } from '@/domain/model/types'
import zhHant from '@/i18n/locales/zh-Hant'

vi.mock('@/components/UPlotChart.vue', () => ({ default: { name: 'UPlotChart', template: '<div />' } }))

function ch(name: string, data: number[]): Channel {
  return { name, rawName: name, description: undefined, data: Float32Array.from(data) }
}

function speedLog(shift: number): LogSession {
  const t: number[] = [], v: number[] = []
  for (let i = 0; i < 600; i++) {
    t.push(i * 100)
    const s = (i + shift) * 0.1
    v.push(50 + 30 * Math.sin(s / 7) + 10 * Math.sin(s / 2.3))
  }
  return new LogSession([ch('Time', t), ch('GPS_Speed', v)], { formatId: 'csv', createdDate: null, headerInfo: {} })
}

beforeEach(() => setActivePinia(createPinia()))

async function alignedPanel() {
  const files = useFileStore()
  const base = files.addMergedSession('base', speedLog(0))
  const gps = files.addMergedSession('gpsB', speedLog(-100))
  const other = files.addMergedSession('gpsC', speedLog(150))
  const wrapper = mount(SessionMergePanel, {
    global: { plugins: [createI18n({ legacy: false, locale: 'zh-Hant', messages: { 'zh-Hant': zhHant } })] },
  })
  const [baseSelect, gpsSelect] = wrapper.findAll('select')
  const pick = async (select: DOMWrapper<Element>, id: number) => {
    const el = select.element as HTMLSelectElement
    const name = files.files.find((f) => f.id === id)!.name
    el.selectedIndex = Array.from(el.options).findIndex((o) => o.textContent!.trim() === name)
    await select.trigger('change')
  }
  await pick(baseSelect!, base)
  await pick(gpsSelect!, gps)
  await wrapper.get('button.align').trigger('click')
  await flushPromises()
  expect(wrapper.find('.offset-panel').exists()).toBe(true)
  return { wrapper, files, pick, baseSelect: baseSelect!, gpsSelect: gpsSelect!, gps, other }
}

function panelState(wrapper: Awaited<ReturnType<typeof alignedPanel>>['wrapper']) {
  return {
    offsetShown: wrapper.find('.offset-panel').exists(),
    errorShown: wrapper.find('.error').exists(),
    mergeDisabled: wrapper.get('button.merge').attributes('disabled') !== undefined,
  }
}

const CLEARED = { offsetShown: false, errorShown: false, mergeDisabled: true }

describe('SessionMergePanel pair change', () => {
  it('drops the offset when the GPS file changes', async () => {
    const { wrapper, pick, gpsSelect, other } = await alignedPanel()
    await pick(gpsSelect, other)
    expect(panelState(wrapper)).toEqual(CLEARED)
  })

  it('drops the offset when the base file changes', async () => {
    const { wrapper, pick, baseSelect, other } = await alignedPanel()
    await pick(baseSelect, other)
    expect(panelState(wrapper)).toEqual(CLEARED)
  })

  it('drops the offset when a picked record loads a different session', async () => {
    const { wrapper, files, gps } = await alignedPanel()
    files.replaceSession(gps, speedLog(300), 1)
    await flushPromises()
    expect(panelState(wrapper)).toEqual(CLEARED)
  })
})
