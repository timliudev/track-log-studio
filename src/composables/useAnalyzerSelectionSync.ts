import { computed, watch } from 'vue'
import { useFileStore } from '@/stores/fileStore'
import { useAnalyzerStore } from '@/stores/analyzerStore'
import { useLapStore } from '@/stores/lapStore'
import { useSectorStore } from '@/stores/sectorStore'
import { extractGpsTrack } from '@/domain/analysis/gpsTrack'
import { circuitKey, circuitKeysMatch } from '@/domain/persist/circuitKey'

/**
 * B137 — keeps the analyzer's primary / comparison selection consistent with
 * the set of ready files. It used to live in AnalyzerView, but that view is
 * lazy-loaded behind a `<Transition mode="out-in">`, so on a tab switch the
 * shared FileBar was already in analyzer mode (showing no primary) for a few
 * hundred ms before the watcher ran. Installed once from App.vue, it is
 * always in effect regardless of which tab is mounted.
 *
 * Semantics (unchanged from the AnalyzerView original):
 *  - comparisons = selected sessions that are still ready and not the primary
 *  - primary vanished/unset → promote first comparison, else first ready file;
 *    B55: fold the promoted recording's per-lap state into the primary facet
 *    via lapStore.swapPrimarySession(null, next) BEFORE flipping activeFileId
 *  - otherwise just prune vanished comparisons
 *
 * It also owns the one rule for when geometry-bound state is dropped: the
 * line, gates, valid-lap bands and lap-keyed state belong to the primary's
 * CIRCUIT. They are dropped when the primary becomes a recording of another
 * circuit (by any route) or when no recording is left, and kept otherwise
 * (B55). "No GPS" counts as its own circuit, so two GPS-less recordings keep
 * them too. Lives here because the reset watchers in useLaps/useSectors only
 * exist while AnalyzerView is mounted.
 *
 * Callers changing the primary must migrate lap state
 * (`swapPrimarySession`) BEFORE writing `activeFileId`: the reset runs
 * synchronously on that write, and a later swap would bring back selections
 * made under the other circuit's line.
 */
export function useAnalyzerSelectionSync(): void {
  const fileStore = useFileStore()
  const analyzer = useAnalyzerStore()
  const lapStore = useLapStore()
  const sectorStore = useSectorStore()

  function resetGeometry(): void {
    // This is not a same-circuit swap any more: let useLaps treat the track
    // change as a fresh recording (in particular, suggest bands for it).
    lapStore.primarySwapPending = false
    lapStore.clearLine()
    lapStore.clearSelection()
    lapStore.clearSessionSelection()
    lapStore.clearExcluded()
    lapStore.clearLapTimeBand()
    lapStore.clearLapDistanceBand()
    lapStore.clearOffsets()
    sectorStore.clearAll()
  }

  /** Circuit of the primary recording; undefined while there is none (also
   *  momentarily, between a removal and the promotion that follows). */
  const primaryCircuit = computed<string | null | undefined>(() => {
    const id = analyzer.activeFileId
    const session = id == null ? undefined : fileStore.getSession(id)
    return session ? circuitKey(extractGpsTrack(session)) : undefined
  })

  // 'sync' so the reset lands before any watcher of the new track: before
  // useLaps seeds a line for it and before circuit persistence can save.
  let geometryCircuit: string | null | undefined
  watch(
    primaryCircuit,
    (next) => {
      if (next === undefined) return
      const prev = geometryCircuit
      geometryCircuit = next
      if (prev === undefined || prev === next) return
      if (prev === null || next === null || !circuitKeysMatch(prev, next)) resetGeometry()
    },
    { immediate: true, flush: 'sync' },
  )

  const readyFiles = computed(() => fileStore.files.filter((f) => f.status === 'ready'))

  watch(
    readyFiles,
    (files) => {
      const readyIds = new Set(files.map((file) => file.id))
      const comparisons = analyzer.selectedSessions.filter(
        (id) => readyIds.has(id) && id !== analyzer.activeFileId,
      )
      const activeExists = analyzer.activeFileId != null && readyIds.has(analyzer.activeFileId)
      if (!activeExists) {
        const nextPrimary = comparisons[0] ?? files[0]?.id ?? null
        // B55 — the outgoing primary's file is GONE (removed/failed), so
        // there's nothing to fold it back into; but if a comparison recording
        // is being promoted in its place, that recording's own per-lap state
        // should become the new primary-facet state, same as an explicit
        // FileBar makePrimary swap (see lapStore.swapPrimarySession).
        if (nextPrimary != null) lapStore.swapPrimarySession(null, nextPrimary)
        const lostLast = nextPrimary == null && analyzer.activeFileId != null
        analyzer.activeFileId = nextPrimary
        analyzer.selectedSessions = comparisons.filter((id) => id !== nextPrimary)
        // After activeFileId: persistence stops saving only once the primary
        // has changed, and would otherwise save the cleared geometry.
        if (lostLast) resetGeometry()
      } else if (comparisons.length !== analyzer.selectedSessions.length) {
        analyzer.selectedSessions = comparisons
      }
    },
    { immediate: true },
  )
}
