// @vitest-environment happy-dom
// Several multi-session archives picked at once each need their own session
// choice; a later one must not replace an unanswered dialog.
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { createI18n } from 'vue-i18n'
import FileBar from '@/components/FileBar.vue'
import { useFileStore } from '@/stores/fileStore'
import { LogSession } from '@/domain/model/LogSession'
import zhHant from '@/i18n/locales/zh-Hant'

const { inspectRcnxFile, inspectRczFile, extractZipFile, parseFile } = vi.hoisted(() => ({
  inspectRcnxFile: vi.fn(),
  inspectRczFile: vi.fn(),
  extractZipFile: vi.fn(),
  parseFile: vi.fn(),
}))
vi.mock('@/domain/import/lazyLoaders', () => ({ inspectRcnxFile, inspectRczFile, extractZipFile }))
vi.mock('@/composables/useLogImport', () => ({ useLogImport: () => ({ parseFile }) }))

const rcnxSessions = [
  { n: 0, waypointCount: 10, hasLapData: false },
  { n: 1, waypointCount: 20, hasLapData: false },
]
const rczSessions = [
  { key: 'a', deviceCount: 1, gpsDeviceId: 1 },
  { key: 'b', deviceCount: 1, gpsDeviceId: 1 },
]

async function pickFiles(names: string[]) {
  const wrapper = mount(FileBar, {
    global: {
      plugins: [createI18n({ legacy: false, locale: 'zh-Hant', messages: { 'zh-Hant': zhHant } })],
      directives: { tooltip: () => undefined },
    },
  })
  const files = names.map((n) => new File([n.endsWith('.rcz') ? 'PK' : 'SQLite format 3\0'], n))
  const input = wrapper.get('input[name="logfile"]')
  Object.defineProperty(input.element, 'files', { configurable: true, value: files })
  await input.trigger('change')
  const store = useFileStore()
  await vi.waitFor(() => expect(inspectRcnxFile.mock.calls.length + inspectRczFile.mock.calls.length).toBe(names.length))
  await flushPromises()
  const states = () => store.files.map((f) => `${f.name}:${f.status}`)
  /** File names shown by open dialogs (a closing one may linger while animating). */
  const asking = () => wrapper.findAll('.rcnx-picker-file').map((p) => p.text().split(': ')[1])
  return { wrapper, store, states, asking }
}

beforeEach(() => {
  setActivePinia(createPinia())
  inspectRcnxFile.mockReset().mockResolvedValue(rcnxSessions)
  inspectRczFile.mockReset().mockResolvedValue(rczSessions)
  parseFile.mockReset().mockImplementation(async () =>
    new LogSession(
      [{ name: 'Time', rawName: 'Time', description: undefined, data: new Float32Array([0, 1]) }],
      { formatId: 'rcnx', createdDate: null, headerInfo: {} },
    ),
  )
})

describe('FileBar session picker queue', () => {
  it('asks for each multi-session archive in turn', async () => {
    const { wrapper, states, asking } = await pickFiles(['a.rcnx', 'b.rcnx'])
    expect(asking()).toEqual(['a.rcnx'])

    await wrapper.get('.rcnx-session-btn').trigger('click')
    await flushPromises()
    expect(states()).toEqual(['a.rcnx:ready', 'b.rcnx:parsing'])
    expect(asking()).toEqual(['b.rcnx'])

    await wrapper.get('.rcnx-session-btn').trigger('click')
    await flushPromises()
    expect(states()).toEqual(['a.rcnx:ready', 'b.rcnx:ready'])
  })

  it('moves on to the next archive when one is cancelled', async () => {
    const { wrapper, states, asking } = await pickFiles(['a.rcnx', 'b.rcz'])
    expect(asking()).toEqual(['a.rcnx'])

    await wrapper.get('.rcnx-picker-cancel').trigger('click')
    await flushPromises()
    expect(states()).toEqual(['b.rcz:parsing'])
    await vi.waitFor(() => expect(asking()).toEqual(['b.rcz']))

    const open = wrapper.findAll('.rcnx-session-btn').at(-1)!
    await open.trigger('click')
    await flushPromises()
    expect(states()).toEqual(['b.rcz:ready'])
  })

  it('skips a queued archive whose record was removed', async () => {
    const { wrapper, store, asking } = await pickFiles(['a.rcnx', 'b.rcnx', 'c.rcnx'])
    store.removeFile(store.files.find((f) => f.name === 'b.rcnx')!.id)
    await wrapper.get('.rcnx-session-btn').trigger('click')
    await flushPromises()
    expect(asking()).toEqual(['c.rcnx'])
  })
})
