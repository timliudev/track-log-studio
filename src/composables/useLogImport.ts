import ParseWorker from '@/workers/parse.worker?worker'
import type { LogSession } from '@/domain/model/LogSession'
import type { ParseRequest, ParseResponse } from '@/workers/parseProtocol'
import { rebuildLogSession } from '@/workers/rebuildSession'

type ProgressFn = (fraction: number) => void

interface Pending {
  resolve: (session: LogSession) => void
  reject: (error: Error) => void
  onProgress?: ProgressFn
}

// One shared worker reused across parses; requests are correlated by id.
let worker: Worker | null = null
let nextId = 1
const pending = new Map<number, Pending>()

/**
 * A crashed worker (or an unreadable reply) never answers: reject everything in
 * flight and drop it, so callers show their error state and the next import
 * starts a fresh one.
 */
function dropWorker(failed: Worker, reason: string): void {
  if (worker !== failed) return
  worker = null
  failed.terminate()
  const waiting = [...pending.values()]
  pending.clear()
  for (const p of waiting) p.reject(new Error(reason))
}

function ensureWorker(): Worker {
  if (worker) return worker
  const created = new ParseWorker()
  worker = created
  created.onerror = (event: ErrorEvent) => {
    dropWorker(created, `Parse worker crashed${event.message ? `: ${event.message}` : ''}`)
  }
  created.onmessageerror = () => dropWorker(created, 'Parse worker sent an unreadable reply')
  created.onmessage = (event: MessageEvent<ParseResponse>) => {
    const msg = event.data
    const p = pending.get(msg.id)
    if (!p) return
    if (msg.kind === 'progress') {
      p.onProgress?.(msg.fraction)
    } else if (msg.kind === 'done') {
      pending.delete(msg.id)
      p.resolve(rebuildLogSession(msg.channels, msg.meta))
    } else {
      pending.delete(msg.id)
      p.reject(new Error(msg.message))
    }
  }
  return worker
}

/**
 * Parse log files off the main thread. Parsing is serialised through a single
 * worker (memory-friendly for large files); progress is reported per file. The
 * importer is selected in the worker by `importerId`.
 */
export function useLogImport(): {
  parseFile: (
    file: File,
    importerId: string,
    onProgress?: ProgressFn,
    sessionIndex?: number,
    rczSessionKey?: string,
  ) => Promise<LogSession>
} {
  function parseFile(
    file: File,
    importerId: string,
    onProgress?: ProgressFn,
    sessionIndex?: number,
    rczSessionKey?: string,
  ): Promise<LogSession> {
    const w = ensureWorker()
    const id = nextId++
    return new Promise<LogSession>((resolve, reject) => {
      pending.set(id, { resolve, reject, onProgress })
      w.postMessage({ id, importerId, file, sessionIndex, rczSessionKey } satisfies ParseRequest)
    })
  }

  return { parseFile }
}
