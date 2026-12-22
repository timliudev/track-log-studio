import { describe, it, expect, vi, beforeEach } from 'vitest'

class FakeWorker {
  static instances: FakeWorker[] = []
  onmessage: ((e: { data: unknown }) => void) | null = null
  onerror: ((e: unknown) => void) | null = null
  onmessageerror: ((e: unknown) => void) | null = null
  posted: { id: number }[] = []
  terminated = false
  constructor() {
    FakeWorker.instances.push(this)
  }
  postMessage(msg: { id: number }): void {
    this.posted.push(msg)
  }
  terminate(): void {
    this.terminated = true
  }
}

vi.mock('@/workers/parse.worker?worker', () => ({ default: FakeWorker }))

const file = {} as File

async function freshImport() {
  vi.resetModules()
  FakeWorker.instances = []
  const { useLogImport } = await import('@/composables/useLogImport')
  return useLogImport()
}

/** 'pending' if the promise has not settled after the microtask queue drains. */
function state(p: Promise<unknown>): Promise<string> {
  return Promise.race([
    p.then(
      () => 'resolved',
      (e: Error) => `rejected: ${e.message}`,
    ),
    new Promise<string>((r) => setTimeout(() => r('pending'), 0)),
  ])
}

describe('useLogImport — worker failure', () => {
  beforeEach(() => {
    FakeWorker.instances = []
  })

  for (const handler of ['onerror', 'onmessageerror'] as const) {
    it(`${handler} rejects every pending parse and starts a new worker next time`, async () => {
      const { parseFile } = await freshImport()
      const a = parseFile(file, 'loga')
      const b = parseFile(file, 'vbo')
      const first = FakeWorker.instances[0]
      first[handler]?.({ message: 'out of memory' })

      expect(await state(a)).toMatch(/^rejected: Parse worker/)
      expect(await state(b)).toMatch(/^rejected: Parse worker/)
      expect(first.terminated).toBe(true)

      const c = parseFile(file, 'loga')
      expect(FakeWorker.instances).toHaveLength(2)
      const second = FakeWorker.instances[1]
      second.onmessage?.({ data: { id: second.posted[0].id, kind: 'error', message: 'bad file' } })
      expect(await state(c)).toBe('rejected: bad file')

      // A late event from the dropped worker must not touch the new one.
      const d = parseFile(file, 'loga')
      first[handler]?.({ message: 'again' })
      expect(await state(d)).toBe('pending')
      expect(second.terminated).toBe(false)
    })
  }
})
