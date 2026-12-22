import { computed, ref, watch, type ComputedRef, type Ref } from 'vue'
import { useFileStore, type ImportedFile } from '@/stores/fileStore'
import { LogSession } from '@/domain/model/LogSession'
import { crossCorrelateOffset, type AlignmentResult } from '@/domain/analysis/sessionAlign'
import { mergeSessions } from '@/domain/analysis/sessionMerge'
import { resolveSpeedChannel } from '@/domain/analysis/cornerSpeed'
import { buildMergeOverlay, type MergeOverlayData } from '@/domain/analysis/mergePreview'

/** Point cap for the live alignment-preview chart — see buildMergeOverlay's
 *  own default rationale (cheap enough to redo on every ±100ms nudge). */
const PREVIEW_MAX_POINTS = 400

/** Lag search window and scan step passed to {@link crossCorrelateOffset} —
 *  generous defaults per docs/PHASE5-MERGE-STATUS.md's suggestion #6: two
 *  independently-started recorders could be many seconds (even minutes) apart,
 *  and a coarser 100ms scan step is plenty of precision for a manual nudge to
 *  refine afterwards. */
const DEFAULT_MAX_LAG_MS = 60_000
const DEFAULT_STEP_MS = 100

/** A speed channel whose whole recording spans less than this (km/h) carries no
 *  signal to correlate on (e.g. GPS_Speed of a logger that never got a fix). */
const MIN_ALIGN_SPEED_SPAN_KMH = 1

function hasSpeedVariation(data: ArrayLike<number>): boolean {
  let min = Infinity
  let max = -Infinity
  for (let i = 0; i < data.length; i++) {
    const v = data[i]
    if (!Number.isFinite(v)) continue
    if (v < min) min = v
    if (v > max) max = v
    if (max - min >= MIN_ALIGN_SPEED_SPAN_KMH) return true
  }
  return false
}

/** The speed channel to align on: like {@link resolveSpeedChannel}, but skips a
 *  flat/dead GPS_Speed in favour of a live Vehicle_Speed. */
function alignSpeedChannel(session: LogSession): string | null {
  const live = ['GPS_Speed', 'Vehicle_Speed'].find((name) => {
    const data = session.get(name)?.data
    return data !== undefined && hasSpeedVariation(data)
  })
  return live ?? resolveSpeedChannel(session)
}

/** Manual offset nudge step (ms) for the fine-tune +/- buttons. */
export const NUDGE_STEP_MS = 100

/** One candidate session offered to the merge panel's pickers. */
export interface MergeCandidate {
  id: number
  name: string
  /** True when this file's own speed channel resolves (needed to align/merge). */
  hasSpeedChannel: boolean
}

/**
 * Phase 5 UI wiring: pick a "base" session (e.g. a .loga with broken/missing
 * GPS) and a "GPS" session (e.g. a RaceChrono .nmea) from the ready files in
 * fileStore, auto-detect the clock offset between them via cross-correlating
 * their speed channels, let the user nudge that offset by hand, and — once
 * happy — merge the GPS channels into the base session's own time axis and
 * register the result back into fileStore as a new ready session (so it's
 * immediately usable in the analyzer and exportable via the converter).
 *
 * Kept as a composable (not inlined in a component) per the project's
 * AnalyzerView-composables architecture: this is pure state + orchestration
 * over the domain functions (sessionAlign.ts/sessionMerge.ts), no rendering.
 */
export function useSessionMerge(): {
  candidates: ComputedRef<MergeCandidate[]>
  baseId: Ref<number | null>
  gpsId: Ref<number | null>
  canAlign: ComputedRef<boolean>
  alignment: Ref<AlignmentResult | null>
  offsetMs: Ref<number | null>
  overlay: ComputedRef<MergeOverlayData | null>
  autoAlign: () => void
  nudge: (deltaMs: number) => void
  canMerge: ComputedRef<boolean>
  merge: () => number | null
  lastError: Ref<string | null>
} {
  const fileStore = useFileStore()

  const baseId = ref<number | null>(null)
  const gpsId = ref<number | null>(null)
  const offsetMs = ref<number | null>(null)
  const lastError = ref<string | null>(null)

  // Every ready file is offered on both sides — Phase 5's use case (loga with
  // broken GPS + a clean .nmea) is the common one, but nothing here requires
  // the GPS side to literally be format 'nmea', so no format filtering: the
  // user picks any two ready sessions.
  const candidates = computed<MergeCandidate[]>(() =>
    fileStore.readyFiles.map((f: ImportedFile) => {
      const session = fileStore.getSession(f.id)
      return {
        id: f.id,
        name: f.name,
        hasSpeedChannel: session != null && resolveSpeedChannel(session) != null,
      }
    }),
  )

  const canAlign = computed(() => {
    if (baseId.value == null || gpsId.value == null || baseId.value === gpsId.value) return false
    const base = fileStore.getSession(baseId.value)
    const gps = fileStore.getSession(gpsId.value)
    return base != null && gps != null && resolveSpeedChannel(base) != null && resolveSpeedChannel(gps) != null
  })

  const alignment = ref<AlignmentResult | null>(null)

  /** Run cross-correlation now (not reactive/computed on purpose — this is an
   *  explicit, potentially expensive action the user triggers, not something
   *  that should silently re-run on every dependency tick). */
  function autoAlign(): void {
    lastError.value = null
    alignment.value = null
    if (!canAlign.value || baseId.value == null || gpsId.value == null) return

    const base = fileStore.getSession(baseId.value)
    const gps = fileStore.getSession(gpsId.value)
    const baseSpeedName = base ? alignSpeedChannel(base) : null
    const gpsSpeedName = gps ? alignSpeedChannel(gps) : null
    const baseTime = base?.timeChannel
    const gpsTime = gps?.timeChannel
    if (!base || !gps || !baseSpeedName || !gpsSpeedName || !baseTime || !gpsTime) {
      lastError.value = 'missingSpeedOrTime'
      return
    }
    const baseSpeed = base.get(baseSpeedName)
    const gpsSpeed = gps.get(gpsSpeedName)
    if (!baseSpeed || !gpsSpeed) {
      lastError.value = 'missingSpeedOrTime'
      return
    }

    const result = crossCorrelateOffset(baseSpeed.data, baseTime.data, gpsSpeed.data, gpsTime.data, {
      maxLagMs: DEFAULT_MAX_LAG_MS,
      stepMs: DEFAULT_STEP_MS,
    })
    if (!result) {
      lastError.value = 'alignFailed'
      return
    }
    alignment.value = result
    offsetMs.value = result.offsetMs
  }

  /** Fine-tune the auto-detected (or manually started) offset by `deltaMs`,
   *  without re-running correlation — see PHASE5-MERGE-STATUS.md #3. */
  function nudge(deltaMs: number): void {
    offsetMs.value = (offsetMs.value ?? 0) + deltaMs
  }

  /**
   * Live alignment-preview overlay: both sessions' speed curves resampled
   * onto a shared, decimated time grid with the current `offsetMs` applied to
   * the GPS side — recomputed reactively so every ±100ms nudge (or a fresh
   * autoAlign) immediately redraws the preview chart, without re-running the
   * (more expensive) cross-correlation search. Null until both sessions are
   * picked, both resolve a speed+time channel, and an offset exists.
   */
  const overlay = computed<MergeOverlayData | null>(() => {
    if (baseId.value == null || gpsId.value == null || offsetMs.value == null) return null
    const base = fileStore.getSession(baseId.value)
    const gps = fileStore.getSession(gpsId.value)
    if (!base || !gps) return null

    const baseSpeedName = alignSpeedChannel(base)
    const gpsSpeedName = alignSpeedChannel(gps)
    const baseTime = base.timeChannel
    const gpsTime = gps.timeChannel
    if (!baseSpeedName || !gpsSpeedName || !baseTime || !gpsTime) return null

    const baseSpeed = base.get(baseSpeedName)
    const gpsSpeed = gps.get(gpsSpeedName)
    if (!baseSpeed || !gpsSpeed) return null

    return buildMergeOverlay(baseSpeed.data, baseTime.data, gpsSpeed.data, gpsTime.data, {
      offsetMs: offsetMs.value,
      maxPoints: PREVIEW_MAX_POINTS,
    })
  })

  // A previously picked base/GPS session can vanish out from under the panel
  // (e.g. fileStore.removeFile while the merge panel is open) — the picker's
  // <select> would then show a blank/stale option even though canAlign/
  // canMerge already correctly fall back to false. Watch the live candidate
  // list and drop any id that's no longer present, clearing the derived
  // alignment/offset state that only makes sense for a still-picked pair.
  watch(
    candidates,
    (list) => {
      const validIds = new Set(list.map((c) => c.id))
      let stale = false
      if (baseId.value != null && !validIds.has(baseId.value)) {
        baseId.value = null
        stale = true
      }
      if (gpsId.value != null && !validIds.has(gpsId.value)) {
        gpsId.value = null
        stale = true
      }
      if (stale) {
        alignment.value = null
        offsetMs.value = null
        lastError.value = null
      }
    },
    // Sync flush: fileStore.removeFile should invalidate a stale pick
    // immediately (not on the next microtask/render tick) so canAlign/
    // canMerge and the picker's bound v-model are consistent as soon as the
    // caller's removeFile() call returns.
    { flush: 'sync' },
  )

  const canMerge = computed(() => canAlign.value && offsetMs.value != null)

  /** Build the merged session and register it into fileStore. Returns the new
   *  file id, or null if inputs are missing/merge failed (see sessionMerge.ts). */
  function merge(): number | null {
    lastError.value = null
    if (baseId.value == null || gpsId.value == null || offsetMs.value == null) return null
    const base = fileStore.getSession(baseId.value)
    const gps = fileStore.getSession(gpsId.value)
    if (!base || !gps) return null

    const channels = mergeSessions(base, gps, { offsetMs: offsetMs.value })
    if (!channels) {
      lastError.value = 'mergeFailed'
      return null
    }

    const merged = new LogSession(channels, base.meta)
    const baseFile = fileStore.files.find((f) => f.id === baseId.value)
    const baseName = baseFile ? baseFile.name.replace(/\.[^./]+$/, '') : 'session'
    const name = `${baseName}_merged.loga`
    return fileStore.addMergedSession(name, merged)
  }

  return {
    candidates,
    baseId,
    gpsId,
    canAlign,
    alignment,
    offsetMs,
    overlay,
    autoAlign,
    nudge,
    canMerge,
    merge,
    lastError,
  }
}
