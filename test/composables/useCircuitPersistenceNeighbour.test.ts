// The key is the GPS median rounded to a grid, so two visits to one circuit can
// round to neighbouring cells. A saved setup must still be found, and edits must
// keep going to that record.
import { nextTick } from 'vue'
import { createPinia, setActivePinia } from 'pinia'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useCircuitPersistence } from '@/composables/useCircuitPersistence'
import { useAnalyzerStore } from '@/stores/analyzerStore'
import { useFileStore } from '@/stores/fileStore'
import { useLapStore } from '@/stores/lapStore'
import { useTrackLibraryStore } from '@/stores/trackLibraryStore'
import { LogSession } from '@/domain/model/LogSession'
import type { CircuitSetup } from '@/domain/persist/circuitStore'

const { db } = vi.hoisted(() => ({ db: new Map<string, unknown>() }))
vi.mock('idb', () => ({
  openDB: async () => ({
    get: async (_s: string, k: string) => db.get(k),
    put: async (_s: string, v: { key: string }) => void db.set(v.key, v),
    getAll: async () => [...db.values()],
    delete: async (_s: string, k: string) => void db.delete(k),
  }),
}))

const lineAt = (lat: number) => ({ a: { lat, lon: 121.499 }, b: { lat, lon: 121.501 } })

function save(key: string, lineLat: number): void {
  const setup: CircuitSetup = {
    schemaVersion: 1,
    key,
    trackId: null,
    localOverride: { line: lineAt(lineLat), gates: [] },
    columns: [],
    updatedAt: 1,
  }
  db.set(key, setup)
}

/** Open a recording whose GPS median is at `lat`, and let the restore settle. */
async function visit(lat: number): Promise<void> {
  const data = (v: number) => new Float32Array([v, v, v])
  const session = new LogSession(
    [
      { name: 'GPS_Lat', rawName: 'GPS_Lat', description: undefined, data: data(lat) },
      { name: 'GPS_Lon', rawName: 'GPS_Lon', description: undefined, data: data(121.5) },
    ],
    { formatId: 'nmea', createdDate: null, headerInfo: {} },
  )
  useAnalyzerStore().activeFileId = useFileStore().addMergedSession('a.nmea', session)
  const persistence = useCircuitPersistence()
  await vi.waitFor(() => expect(persistence.circuitGeometryOrigin.value).not.toBe('pending'))
}

/** Edit the line and run the debounced save. */
async function editLine(lat: number): Promise<void> {
  vi.useFakeTimers()
  useLapStore().setLine(lineAt(lat))
  await nextTick()
  await vi.advanceTimersByTimeAsync(1000)
}

const savedLat = (key: string) => (db.get(key) as CircuitSetup).localOverride!.line!.a.lat

beforeEach(() => {
  setActivePinia(createPinia())
  useTrackLibraryStore().tracks = []
  db.clear()
})
afterEach(() => vi.useRealTimers())

describe('circuit restore across a rounding edge', () => {
  it('finds the neighbouring cell and keeps saving there', async () => {
    save('25.000,121.500', 25.1)
    await visit(25.000501)
    expect(useLapStore().line).toEqual(lineAt(25.1))

    await editLine(25.2)
    expect([...db.keys()]).toEqual(['25.000,121.500'])
    expect(savedLat('25.000,121.500')).toBe(25.2)
  })

  it('prefers the exact key over a neighbour', async () => {
    save('25.000,121.500', 25.1)
    save('25.001,121.500', 25.3)
    await visit(25.000501)
    expect(useLapStore().line).toEqual(lineAt(25.3))
  })

  it('takes the nearest of two neighbours', async () => {
    save('24.999,121.500', 25.1)
    save('25.001,121.500', 25.3)
    await visit(25.0004)
    expect(useLapStore().line).toEqual(lineAt(25.3))
  })

  it('saves under the exact key once a record for it appears', async () => {
    save('25.000,121.500', 25.1)
    await visit(25.000501)
    save('25.001,121.500', 25.3) // e.g. a track file imported for this key

    await editLine(25.2)
    expect(savedLat('25.001,121.500')).toBe(25.2)
    expect(savedLat('25.000,121.500')).toBe(25.1)
  })

  it('ignores a setup further than one cell away', async () => {
    save('25.010,121.500', 25.1)
    await visit(25.000501)
    expect(useLapStore().line).toBeNull()
  })
})
