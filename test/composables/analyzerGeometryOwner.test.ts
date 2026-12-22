// @vitest-environment happy-dom
// Lines, gates and lap bands belong to the recordings they were set up on. The
// watchers that reset them live in AnalyzerView, so the reset must also happen
// when the recording leaves while another tab is showing.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { defineComponent, h } from 'vue'
import { createPinia, setActivePinia } from 'pinia'
import { useAnalyzerSelectionSync } from '@/composables/useAnalyzerSelectionSync'
import { useCircuitPersistence } from '@/composables/useCircuitPersistence'
import { useLaps } from '@/composables/useLaps'
import { useSectors } from '@/composables/useSectors'
import { useFileStore } from '@/stores/fileStore'
import { useLapStore } from '@/stores/lapStore'
import { useSectorStore } from '@/stores/sectorStore'
import { LogSession } from '@/domain/model/LogSession'
import type { Channel } from '@/domain/model/types'

const { db } = vi.hoisted(() => ({ db: new Map<string, unknown>() }))
vi.mock('idb', () => ({
  openDB: async () => ({
    get: async (_s: string, k: string) => db.get(k),
    put: async (_s: string, v: { key: string }) => void db.set(v.key, v),
    getAll: async () => [...db.values()],
    delete: async (_s: string, k: string) => void db.delete(k),
  }),
}))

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

let lapCount = -1
const Analyzer = defineComponent({
  setup() {
    const { laps } = useLaps()
    useSectors(laps)
    useCircuitPersistence()
    return () => {
      lapCount = laps.value.length
      return h('div')
    }
  },
})
const App = defineComponent({
  props: { onAnalyzer: Boolean },
  setup(p) {
    useAnalyzerSelectionSync()
    return () => (p.onAnalyzer ? h(Analyzer) : h('div'))
  },
})

beforeEach(() => {
  setActivePinia(createPinia())
  db.clear()
  lapCount = -1
})
afterEach(() => vi.useRealTimers())

/** Load track A in the analyzer and give it a gate and a user-edited band. */
async function setUpTrackA() {
  const files = useFileStore()
  const lap = useLapStore()
  const sectors = useSectorStore()
  const a = files.addMergedSession('trackA', circuit(25, 121.5))
  const wrapper = mount(App, { props: { onAnalyzer: true } })
  await flushPromises()
  sectors.addGate(lap.line!)
  lap.setLapTimeBand({ minSec: 15, maxSec: 25 })
  await flushPromises()
  return { wrapper, files, lap, sectors, a, lineA: JSON.stringify(lap.line) }
}

describe('analyzer geometry ownership', () => {
  it('is reset when the recording is replaced while the analyzer is not mounted', async () => {
    const { wrapper, files, lap, sectors, a, lineA } = await setUpTrackA()
    lap.toggleExcluded(1)
    await wrapper.setProps({ onAnalyzer: false })
    files.removeFile(a)
    await flushPromises()
    files.addMergedSession('trackB', circuit(24, 120.5))
    await flushPromises()
    await wrapper.setProps({ onAnalyzer: true })
    await flushPromises()

    expect(JSON.stringify(lap.line)).not.toBe(lineA)
    expect(sectors.gates).toHaveLength(0)
    expect(lap.lapTimeBandOrigin).not.toBe('user')
    expect(lap.isManuallyExcluded(1)).toBe(false)
    expect(lapCount).toBeGreaterThan(0)
    wrapper.unmount()
  })

  it('survives a tab switch on the same recording', async () => {
    const { wrapper, lap, sectors, lineA } = await setUpTrackA()
    await wrapper.setProps({ onAnalyzer: false })
    await flushPromises()
    await wrapper.setProps({ onAnalyzer: true })
    await flushPromises()

    expect(JSON.stringify(lap.line)).toBe(lineA)
    expect(sectors.gates).toHaveLength(1)
    expect(lap.lapTimeBand).toEqual({ minSec: 15, maxSec: 25 })
    expect(lap.lapTimeBandOrigin).toBe('user')
    wrapper.unmount()
  })

  it('does not overwrite the removed circuit\'s saved setup with empty geometry', async () => {
    vi.useFakeTimers()
    const { wrapper, files, a, lineA } = await setUpTrackA()
    await vi.advanceTimersByTimeAsync(1000)
    files.removeFile(a)
    await vi.advanceTimersByTimeAsync(1000)

    const saved = [...db.values()] as { localOverride: { line: unknown; gates: unknown[] } }[]
    expect(saved).toHaveLength(1)
    expect(JSON.stringify(saved[0]!.localOverride.line)).toBe(lineA)
    expect(saved[0]!.localOverride.gates).toHaveLength(1)
    wrapper.unmount()
  })
})
