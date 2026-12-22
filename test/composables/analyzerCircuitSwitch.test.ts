// @vitest-environment happy-dom
// The start/finish line, sector gates, valid-lap bands and lap-keyed state
// belong to a CIRCUIT. They carry over when another recording of the same
// circuit becomes primary, and must not apply to (or be saved for) any other.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { defineComponent, h } from 'vue'
import { createPinia, setActivePinia } from 'pinia'
import { createI18n } from 'vue-i18n'
import FileBar from '@/components/FileBar.vue'
import AnalyzerView from '@/features/analyzer/AnalyzerView.vue'
import { useAnalyzerSelectionSync } from '@/composables/useAnalyzerSelectionSync'
import { useCircuitPersistence } from '@/composables/useCircuitPersistence'
import { useLaps } from '@/composables/useLaps'
import { useSectorAutoPopulate } from '@/composables/useSectorAutoPopulate'
import { useSectors } from '@/composables/useSectors'
import { useSessionComparison } from '@/composables/useSessionComparison'
import { useAnalyzerStore } from '@/stores/analyzerStore'
import { useFileStore } from '@/stores/fileStore'
import { useLapStore } from '@/stores/lapStore'
import { useSectorStore } from '@/stores/sectorStore'
import { LogSession } from '@/domain/model/LogSession'
import type { Channel } from '@/domain/model/types'
import type { LapLine } from '@/domain/analysis/laps'
import type { CircuitSetup } from '@/domain/persist/circuitStore'
import zhHant from '@/i18n/locales/zh-Hant'

const { db, idbControl } = vi.hoisted(() => ({
  db: new Map<string, unknown>(),
  idbControl: { holdReads: null as Promise<void> | null },
}))
vi.mock('idb', () => ({
  openDB: async () => ({
    get: async (_s: string, k: string) => {
      const value = db.get(k)
      if (idbControl.holdReads) await idbControl.holdReads
      return value
    },
    put: async (_s: string, v: { key: string }) => void db.set(v.key, v),
    getAll: async () => [...db.values()],
    delete: async (_s: string, k: string) => void db.delete(k),
  }),
}))

const KEY_A = '25.000,121.500'
const KEY_B = '24.000,120.500'

function ch(name: string, data: number[]): Channel {
  return { name, rawName: name, description: undefined, data: Float32Array.from(data) }
}

/** Four laps of a circular track centred at lat0/lon0. */
function circuit(lat0: number, lon0: number): LogSession {
  const per = 200
  const t: number[] = [], lat: number[] = [], lon: number[] = []
  for (let i = 0; i < per * 4; i++) {
    const a = (2 * Math.PI * i) / per
    t.push(i * 100)
    lat.push(lat0 + 0.002 * Math.sin(a))
    lon.push(lon0 + 0.002 * Math.cos(a))
  }
  return new LogSession(
    [ch('Time', t), ch('GPS_Lat', lat), ch('GPS_Lon', lon)],
    { formatId: 'csv', createdDate: null, headerInfo: {} },
  )
}
const trackA = () => circuit(25, 121.5)
const trackB = () => circuit(24, 120.5)
function noGps(): LogSession {
  return new LogSession(
    [ch('Time', Array.from({ length: 800 }, (_, i) => i * 100))],
    { formatId: 'loga', createdDate: null, headerInfo: {} },
  )
}

let lapCount = -1
const Analyzer = defineComponent({
  setup() {
    const { laps } = useLaps()
    useSectors(laps)
    const { circuitGeometryOrigin, circuitRestoreEpoch } = useCircuitPersistence()
    useSectorAutoPopulate(laps, circuitGeometryOrigin, circuitRestoreEpoch)
    const { comparisonSessions } = useSessionComparison()
    return () => {
      lapCount = laps.value.length
      return h('div', String(comparisonSessions.value.map((s) => s.laps.length)))
    }
  },
})
const App = defineComponent({
  props: { onAnalyzer: Boolean },
  setup(p) {
    useAnalyzerSelectionSync()
    return () =>
      h('div', [h(FileBar, { analyzerMode: true }), p.onAnalyzer ? h(Analyzer) : h('div')])
  },
})

function mountApp(): VueWrapper<InstanceType<typeof App>> {
  return mount(App, {
    props: { onAnalyzer: true },
    global: {
      plugins: [createI18n({ legacy: false, locale: 'zh-Hant', messages: { 'zh-Hant': zhHant } })],
      directives: { tooltip: () => undefined },
    },
  })
}

beforeEach(() => {
  setActivePinia(createPinia())
  db.clear()
  idbControl.holdReads = null
  lapCount = -1
  vi.useFakeTimers()
})
afterEach(() => vi.useRealTimers())

async function settle(ms = 1000): Promise<void> {
  await flushPromises()
  await vi.advanceTimersByTimeAsync(ms)
  await flushPromises()
}

const saved = (key: string) => db.get(key) as CircuitSetup | undefined
const near = (line: LapLine | null | undefined, lat: number) =>
  line != null && Math.abs(line.a.lat - lat) < 0.01

/** Load A in the analyzer with a gate, a user band and lap-keyed state, and B
 *  as a comparison. */
async function setUp(makeA = trackA, makeB = trackB) {
  const files = useFileStore()
  const lap = useLapStore()
  const sectors = useSectorStore()
  const analyzer = useAnalyzerStore()
  const a = files.addMergedSession('a', makeA())
  const wrapper = mountApp()
  await settle()
  if (lap.line) sectors.addGate(lap.line)
  lap.setLapTimeBand({ minSec: 15, maxSec: 25 })
  const b = files.addMergedSession('b', makeB())
  analyzer.selectedSessions = [b]
  await settle()
  lap.toggleExcluded(1)
  lap.toggleLap(0)
  lap.toggleSessionLap(b, 0)
  lap.toggleSessionExcluded(b, 1)
  lap.nudgeOffset(0, 'time', 1)
  await settle()
  const lineA = JSON.stringify(lap.line)
  const gatesA = sectors.gates.length
  if (lap.line) expect(gatesA).toBeGreaterThan(0)
  return { wrapper, files, lap, sectors, analyzer, a, b, lineA, gatesA }
}
type Ctx = Awaited<ReturnType<typeof setUp>>

const routes: [string, (c: Ctx) => Promise<void> | void][] = [
  ['removing the primary', (c) => c.files.removeFile(c.a)],
  ['make-primary', (c) => c.wrapper.find('.make-primary-btn').trigger('click')],
  [
    'unchecking the primary',
    (c) => c.wrapper.findAll('.analysis-check')[0]!.setValue(false),
  ],
]

function expectNoStateOfA(c: Ctx): void {
  expect(JSON.stringify(c.lap.line)).not.toBe(c.lineA)
  expect(c.sectors.gates.every((g) => near(g, 24))).toBe(true)
  expect(c.lap.lapTimeBandOrigin).not.toBe('user')
  expect(c.lap.selected).toEqual([])
  expect(c.lap.manualExcluded).toEqual([])
  expect(c.lap.selectedAcrossSessions).toEqual([])
  expect(c.lap.manualExcludedBySession).toEqual({})
  expect(c.lap.offsets).toEqual({})
}

describe.each(routes)('another circuit becomes primary by %s', (_name, act) => {
  it.each([true, false])('gives B its own defaults (analyzer mounted: %s)', async (mounted) => {
    const c = await setUp()
    await c.wrapper.setProps({ onAnalyzer: mounted })
    await act(c)
    await settle()
    await c.wrapper.setProps({ onAnalyzer: true })
    await settle()

    expect(c.analyzer.activeFileId).toBe(c.b)
    expect(near(c.lap.line, 24)).toBe(true)
    expectNoStateOfA(c)
    expect(lapCount).toBeGreaterThan(0)
    expect(c.lap.lapTimeBandOrigin).toBe('auto')

    // A later edit saves B's own setup, and A's is intact.
    c.lap.addColumn({ kind: 'lapTime' })
    await settle()
    expect(near(saved(KEY_B)?.localOverride?.line, 24)).toBe(true)
    expect(saved(KEY_B)!.localOverride!.gates.every((g) => near(g, 24))).toBe(true)
    expect(JSON.stringify(saved(KEY_A)!.localOverride!.line)).toBe(c.lineA)
    expect(saved(KEY_A)!.localOverride!.gates).toHaveLength(c.gatesA)
    c.wrapper.unmount()
  })

  it('restores B\'s saved setup when it has one', async () => {
    const line = { a: { lat: 24.0001, lon: 120.501 }, b: { lat: 24.0001, lon: 120.503 } }
    db.set(KEY_B, {
      schemaVersion: 1, key: KEY_B, trackId: null,
      localOverride: { line, gates: [line, line] }, columns: [], updatedAt: 1,
    })
    const c = await setUp()
    await act(c)
    await settle()

    expect(c.lap.line).toEqual(line)
    expect(c.sectors.gates).toHaveLength(2)
    c.wrapper.unmount()
  })
})

describe.each(routes.slice(0, 2))('the same circuit becomes primary by %s', (_name, act) => {
  it.each([true, false])('carries geometry and bands over (mounted: %s)', async (mounted) => {
    // About 50 m apart: same circuit.
    const c = await setUp(trackA, () => circuit(25.0004, 121.5))
    await c.wrapper.setProps({ onAnalyzer: mounted })
    await act(c)
    await settle()
    await c.wrapper.setProps({ onAnalyzer: true })
    await settle()

    expect(c.analyzer.activeFileId).toBe(c.b)
    expect(JSON.stringify(c.lap.line)).toBe(c.lineA)
    expect(c.sectors.gates).toHaveLength(c.gatesA)
    expect(c.lap.lapTimeBand).toEqual({ minSec: 15, maxSec: 25 })
    expect(c.lap.selected).toEqual([0]) // B's own comparison selection
    expect(c.lap.manualExcluded).toEqual([1])
    c.wrapper.unmount()
  })
})

describe('switching back and forth', () => {
  it('restores A after B, even inside the save debounce window', async () => {
    const c = await setUp()
    const moved = { a: { lat: 25.0, lon: 121.501 }, b: { lat: 25.0, lon: 121.503 } }
    c.lap.setLine(moved)
    await flushPromises() // save scheduled, not yet written
    await c.wrapper.find('.make-primary-btn').trigger('click')
    await flushPromises()
    await c.wrapper.find('.make-primary-btn').trigger('click')
    await settle()

    expect(c.analyzer.activeFileId).toBe(c.a)
    expect(c.lap.line).toEqual(moved)
    expect(c.sectors.gates).toHaveLength(c.gatesA)
    expect(saved(KEY_A)!.localOverride!.line).toEqual(moved)
    const b = saved(KEY_B)?.localOverride
    if (b) expect(near(b.line, 24) && b.gates.every((g) => near(g, 24))).toBe(true)
    c.wrapper.unmount()
  })

  it('ignores a restore that was still reading when the analyzer closed', async () => {
    const line = { a: { lat: 25, lon: 121.501 }, b: { lat: 25, lon: 121.503 } }
    db.set(KEY_A, {
      schemaVersion: 1, key: KEY_A, trackId: null,
      localOverride: { line, gates: [line] }, columns: [], updatedAt: 1,
    })
    let release = () => {}
    idbControl.holdReads = new Promise<void>((r) => (release = r))
    const files = useFileStore()
    const a = files.addMergedSession('a', trackA())
    const wrapper = mountApp()
    await flushPromises()
    await wrapper.setProps({ onAnalyzer: false })
    useAnalyzerStore().selectedSessions = [files.addMergedSession('b', trackB())]
    files.removeFile(a)
    await flushPromises()
    release()
    await settle()

    expect(near(useLapStore().line, 25)).toBe(false)
    expect(useSectorStore().gates).toEqual([])
    wrapper.unmount()
  })
})

describe('through the real AnalyzerView', () => {
  it('saves nothing of A under B\'s key after B is promoted', async () => {
    const Root = defineComponent({
      setup() {
        useAnalyzerSelectionSync()
        return () => h(AnalyzerView)
      },
    })
    const files = useFileStore()
    const analyzer = useAnalyzerStore()
    const lap = useLapStore()
    const sectors = useSectorStore()
    const a = files.addMergedSession('a', trackA())
    const wrapper = mount(Root, {
      global: {
        plugins: [createI18n({ legacy: false, locale: 'zh-Hant', messages: { 'zh-Hant': zhHant } })],
        directives: { tooltip: () => undefined },
        stubs: { CssGridGrid: true, DashboardCard: true, CardMenu: true },
      },
    })
    await settle()
    sectors.addGate(lap.line!)
    const b = files.addMergedSession('b', trackB())
    analyzer.selectedSessions = [b]
    await settle()
    const gatesA = sectors.gates.length
    files.removeFile(a)
    await settle()
    lap.addColumn({ kind: 'lapTime' })
    await settle()

    expect(near(lap.line, 24)).toBe(true)
    expect(near(saved(KEY_B)?.localOverride?.line, 24)).toBe(true)
    expect(saved(KEY_B)!.localOverride!.gates.every((g) => near(g, 24))).toBe(true)
    expect(near(saved(KEY_A)!.localOverride!.line, 25)).toBe(true)
    expect(saved(KEY_A)!.localOverride!.gates).toHaveLength(gatesA)
    wrapper.unmount()
  })
})

describe('the primary\'s session replaced in place (.rcnx switch)', () => {
  it.each([
    ['another circuit', trackB, false],
    ['the same circuit', trackA, true],
  ])('keeps geometry only for %s', async (_n, make, kept) => {
    const c = await setUp()
    c.lap.primarySwapPending = true // what FileBar's session switcher does
    c.files.replaceSession(c.a, make(), 1)
    await settle()

    expect(JSON.stringify(c.lap.line) === c.lineA).toBe(kept)
    expect(c.lap.lapTimeBandOrigin === 'user').toBe(kept)
    c.wrapper.unmount()
  })
})

describe('recordings without GPS', () => {
  it.each(routes.slice(0, 2))('drops A\'s bands and line for a GPS-less B (%s)', async (_n, act) => {
    const c = await setUp(trackA, noGps)
    await act(c)
    await settle()

    expect(c.analyzer.activeFileId).toBe(c.b)
    expect(c.lap.line).toBeNull()
    expect(c.sectors.gates).toEqual([])
    expect(c.lap.lapTimeBandOrigin).not.toBe('user')
    expect(lapCount).toBe(1) // whole-recording span
    c.lap.addColumn({ kind: 'lapTime' })
    await settle()
    expect([...db.keys()]).toEqual([KEY_A])
    expect(saved(KEY_A)!.localOverride!.gates).toHaveLength(c.gatesA)
    c.wrapper.unmount()
  })

  it.each(routes.slice(0, 2))('gives a GPS B its own line after a GPS-less A (%s)', async (_n, act) => {
    const c = await setUp(noGps, trackB)
    await act(c)
    await settle()

    expect(near(c.lap.line, 24)).toBe(true)
    expect(c.lap.lapTimeBandOrigin).toBe('auto')
    expect(c.lap.selected).toEqual([])
    c.wrapper.unmount()
  })

  it('keeps bands and lap state between two GPS-less recordings', async () => {
    const c = await setUp(noGps, noGps)
    await c.wrapper.find('.make-primary-btn').trigger('click')
    await settle()

    expect(c.lap.lapTimeBand).toEqual({ minSec: 15, maxSec: 25 })
    expect(c.lap.selected).toEqual([0])
    c.wrapper.unmount()
  })
})
