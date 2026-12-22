// Converted files are a snapshot of one format and one set of recordings. Once
// either changes, the list and the ZIP built from it would be wrong.
import { createPinia, setActivePinia } from 'pinia'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { useConverterStore } from '@/stores/converterStore'
import { useFileStore } from '@/stores/fileStore'
import { LogSession } from '@/domain/model/LogSession'

function session(): LogSession {
  return new LogSession(
    [
      { name: 'Time', rawName: 'Time', description: undefined, data: Float32Array.of(0, 100) },
      { name: 'GPS_Lat', rawName: 'GPS_Lat', description: undefined, data: Float32Array.of(25, 25) },
      { name: 'GPS_Lon', rawName: 'GPS_Lon', description: undefined, data: Float32Array.of(121, 121) },
    ],
    { formatId: 'csv', createdDate: null, headerInfo: {} },
  )
}

beforeEach(() => {
  setActivePinia(createPinia())
  vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => {}, removeItem: () => {} })
})

function converted() {
  const files = useFileStore()
  const store = useConverterStore()
  const a = files.addMergedSession('a.csv', session())
  files.addMergedSession('b.csv', session())
  expect(store.convertAll().length).toBeGreaterThan(1)
  return { files, store, a }
}

describe('converterStore results', () => {
  it('are cleared when the output format changes', () => {
    const { store } = converted()
    store.setOutputFormat('vbo')
    expect(store.results).toEqual([])
  })

  it('are cleared when a file is removed', () => {
    const { files, store, a } = converted()
    files.removeFile(a)
    expect(store.results).toEqual([])
  })

  it('are cleared when another file becomes ready', () => {
    const { files, store } = converted()
    files.addMergedSession('c.csv', session())
    expect(store.results).toEqual([])
  })

  it('are cleared when a record loads a different session', () => {
    const { files, store, a } = converted()
    files.replaceSession(a, session(), 1)
    expect(store.results).toEqual([])
  })

  it('stay while the format and the ready recordings are unchanged', () => {
    const { files, store } = converted()
    const id = files.beginImport(new File(['x'], 'still-parsing.loga'))
    files.setProgress(id, 0.5)
    store.setOutputFormat(store.outputFormat)
    expect(store.results.length).toBeGreaterThan(1)
  })

  it('survive a conversion started right after picking a format', async () => {
    const { store } = converted()
    store.setOutputFormat('vbo')
    store.convertAll()
    await Promise.resolve()
    expect(store.results.length).toBeGreaterThan(0)
  })
})
