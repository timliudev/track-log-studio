import { getCurrentScope, onScopeDispose, ref, watch, type Ref } from 'vue'
import { useActiveSession } from '@/composables/useActiveSession'
import { useLapStore } from '@/stores/lapStore'
import { useSectorStore } from '@/stores/sectorStore'
import { useTrackLibraryStore } from '@/stores/trackLibraryStore'
import { circuitCentroid, circuitKey, nearestCircuitMatch } from '@/domain/persist/circuitKey'
import {
  getCircuitSetup,
  listCircuitSetups,
  putCircuitSetup,
  toPlainSetup,
  type CircuitSetup,
} from '@/domain/persist/circuitStore'
import { resolveMatch, trackDefinitionGeometry, type AppliedGeometry } from '@/domain/tracks/matching'
import type { TrackDefinitionV1 } from '@/domain/tracks/schema'
import {
  circuitGeometryOriginForRestore,
  type CircuitGeometryOrigin,
} from '@/domain/analysis/sectorAutoDetection'

/** Debounce (ms) between the last edit and the idb write, so dragging a gate
 *  or line handle doesn't fire an idb write per animation frame. */
const SAVE_DEBOUNCE_MS = 800

/**
 * Local persistence (DESIGN.md §11 D) + SHARED-library auto-apply
 * (docs/CLOUD-TRACK-DESIGN.md §4.2「流程①→②→③」): auto-restores a circuit's
 * saved start/finish line, sector gates and lap-table columns when a track is
 * geolocated to a previously-saved circuit OR a SHARED library entry, and
 * auto-saves the personal fields back to idb (debounced) whenever they
 * change.
 *
 * Phase 1 (already complete before this doc existed) covered flow ① in full:
 * a local `PersonalTrackOverlayV1` hit always wins. Phase 2 (this revision)
 * adds flow ② (SHARED library geo-scan when there's no usable local overlay)
 * and flow ③ (no match at all → leave state alone) via `resolveMatch` —
 * `useCircuitPersistence`'s job is unchanged in spirit: turn "what does
 * §4.2 say to apply" into the SAME store actions Phase 1 already used
 * (`setLine`/`loadDetected`/`addColumn`), so a restore/auto-apply is still
 * indistinguishable from the user recreating that setup by hand.
 *
 * The §4.3 "ambiguous, same-venue multiple layouts" case does NOT auto-pick —
 * this composable surfaces it as `ambiguousMatches` (a ref) for the UI to
 * render a picker; nothing is applied until `chooseTrack` (or `dismissAmbiguous`)
 * resolves it. §4.4's explicit detach is `detachFromSharedTrack`.
 *
 * Ownership: `lapStore.line`/`columns` and `sectorStore.gates` remain the
 * SOLE in-memory owners of this state — idb is a mirror, never a second
 * writer. The save side is a watcher that performs external I/O (idb.put),
 * which is fine (unlike a watcher writing into another Pinia store's state,
 * the #9-desync anti-pattern this codebase avoids elsewhere). The restore
 * side never mutates refs directly: it goes through the SAME store actions
 * that any other caller uses.
 */
export function useCircuitPersistence(): {
  /** Non-null while the current track matches 2+ SHARED library entries
   *  (§4.3) — the UI should render a picker; call `chooseTrack` with one of
   *  these or `dismissAmbiguous` to proceed without applying anything. */
  ambiguousMatches: Ref<TrackDefinitionV1[] | null>
  /** Apply one of `ambiguousMatches` (or any SHARED track) and remember the
   *  choice (writes a `PersonalTrackOverlayV1` with this `trackId`, no
   *  `localOverride`) so future loads of this same circuit resolve straight
   *  to flow ① without asking again. */
  chooseTrack: (track: TrackDefinitionV1) => void
  /** Clear the ambiguous-match prompt without applying anything (flow ③-like
   *  outcome for this load — the user can still pick later via the same UI
   *  if it's shown again, e.g. on next file load of the same circuit). */
  dismissAmbiguous: () => void
  /** Currently-applied SHARED track, if the active circuit's overlay is
   *  attached to one with no local override (§4.4 "not detached" state) — the
   *  UI uses this to show which library entry is in effect and offer detach. */
  appliedSharedTrack: Ref<TrackDefinitionV1 | null>
  /** §4.4 explicit detach: copy the currently-applied geometry (whatever its
   *  source) into `localOverride` and clear `trackId`, so this circuit stops
   *  following future SHARED-library updates and reverts to a plain personal
   *  setup — same effect as if the user had drawn it by hand. */
  detachFromSharedTrack: () => void
  /** B75: settled geometry source for the current circuit. Automatic sector
   *  detection is allowed only for `none`; all other values have precedence. */
  circuitGeometryOrigin: Ref<CircuitGeometryOrigin>
  /** Increments once whenever async restore/matching settles for a new
   *  circuit, allowing one fallback attempt per load without watch loops. */
  circuitRestoreEpoch: Ref<number>
} {
  const { track } = useActiveSession()
  const lapStore = useLapStore()
  const sectorStore = useSectorStore()
  const trackLibrary = useTrackLibraryStore()

  const ambiguousMatches = ref<TrackDefinitionV1[] | null>(null)
  const appliedSharedTrack = ref<TrackDefinitionV1 | null>(null)
  const circuitGeometryOrigin = ref<CircuitGeometryOrigin>('pending')
  const circuitRestoreEpoch = ref(0)

  // The circuit key for the CURRENTLY ACTIVE track, recomputed whenever the
  // track identity changes (file switch). Null when there's no GPS to key by.
  let trackKey: string | null = null
  // The key to save under: `trackKey`, or the neighbouring grid cell whose
  // saved setup was restored for this track.
  let activeKey: string | null = null
  // trackId currently in effect for activeKey (null if none / local-only),
  // mirrored into the next auto-save so flow ① keeps resolving to it.
  let activeTrackId: string | null = null
  // The track whose auto-restore has run (or been skipped). Saving is only
  // allowed while it is still the active one: not while a restore is in flight
  // (that would overwrite the saved setup with pre-restore defaults), and not
  // between a file switch and this composable's watcher seeing it (the live
  // line/gates may already belong to the new file).
  let settledTrack: typeof track.value = null
  // Bumped per track change and on dispose, to drop superseded restores.
  let generation = 0

  // One timer per circuit. A pending save for circuit A must neither be
  // cancelled by an edit to circuit B nor read B's live Pinia state when it
  // eventually fires.
  const pendingSaves = new Map<string, { timer: ReturnType<typeof setTimeout>; run: () => void }>()
  const writes = new Set<Promise<void>>()

  /** Write every debounced save now, so a following read sees it. */
  async function flushSaves(): Promise<void> {
    for (const { timer, run } of [...pendingSaves.values()]) {
      clearTimeout(timer)
      run()
    }
    await Promise.allSettled(writes)
  }

  function scheduleSave(): void {
    if (!activeKey || !settledTrack || track.value !== settledTrack) return
    const key = activeKey
    const exactKey = trackKey
    const trackId = activeTrackId
    clearTimeout(pendingSaves.get(key)?.timer)
    // Snapshot now, before a possible file switch. `toPlainSetup` also strips
    // Vue proxies so the delayed IndexedDB write is structured-cloneable.
    const setup = toPlainSetup({
      schemaVersion: 1,
      key,
      trackId,
      localOverride: { line: lapStore.line, gates: sectorStore.gates },
      columns: lapStore.columns,
      updatedAt: Date.now(),
    })
    const run = (): void => {
      pendingSaves.delete(key)
      const write: Promise<void> = save(setup, exactKey).finally(() => writes.delete(write))
      writes.add(write)
    }
    pendingSaves.set(key, { timer: setTimeout(run, SAVE_DEBOUNCE_MS), run })
  }

  /** A record under the track's own key wins the next restore, so if one has
   *  appeared since (an imported track file), the edit belongs there. */
  async function save(setup: CircuitSetup, exactKey: string | null): Promise<void> {
    const useExact = exactKey && exactKey !== setup.key && (await getCircuitSetup(exactKey))
    await putCircuitSetup(useExact ? { ...setup, key: exactKey } : setup)
  }

  function applyGeometry(geometry: AppliedGeometry | null): void {
    if (geometry?.line) lapStore.setLine(geometry.line)
    // Restoring/auto-applying is not a manual edit — go through
    // `loadDetected` (not `addGate` per gate) so `sectorStore.edited` stays
    // false and a later auto-re-detect doesn't prompt to confirm overwriting
    // a restore the user hasn't touched yet.
    if (geometry) sectorStore.loadDetected(geometry.gates)
  }

  function applyColumns(columns: CircuitSetup['columns']): void {
    if (columns.length === 0) return
    for (const col of [...lapStore.columns]) lapStore.removeColumn(col.id)
    for (const col of columns) lapStore.addColumn(col.metric)
  }

  async function restoreFor(
    target: NonNullable<typeof track.value>,
    key: string,
    at: { lat: number; lon: number },
  ): Promise<void> {
    const mine = generation
    ambiguousMatches.value = null
    appliedSharedTrack.value = null
    if (pendingSaves.size > 0 || writes.size > 0) await flushSaves()
    const saved =
      (await getCircuitSetup(key)) ?? nearestCircuitMatch(key, await listCircuitSetups(), at)
    // The active track may have changed again while this await was in
    // flight (or the analyzer closed); only apply a restore that is current.
    if (mine !== generation) return
    if (saved && saved.key !== key) activeKey = saved.key

    const match = resolveMatch(key, saved, trackLibrary.tracks)
    const origin = circuitGeometryOriginForRestore(match.kind, saved !== null)
    switch (match.kind) {
      case 'localOverride':
        activeTrackId = saved?.trackId ?? null
        applyGeometry(match.geometry)
        break
      case 'sharedTrack':
        activeTrackId = match.track.id
        appliedSharedTrack.value = match.track
        applyGeometry(match.geometry)
        break
      case 'ambiguous':
        activeTrackId = null
        ambiguousMatches.value = match.candidates
        break
      case 'none':
        activeTrackId = null
        break
    }
    if (saved) applyColumns(saved.columns)
    settledTrack = target
    circuitGeometryOrigin.value = origin
    circuitRestoreEpoch.value++
  }

  /** §4.2 "already applied once" bookkeeping: writes an overlay recording
   *  `trackId` with no `localOverride`, so the NEXT load of this circuit hits
   *  flow ① directly (re-reading the SHARED track by id, picking up any
   *  library update) instead of re-scanning §4.3 candidates every time. */
  function rememberSharedChoice(key: string, trackId: string): void {
    const setup: CircuitSetup = {
      schemaVersion: 1,
      key,
      trackId,
      columns: lapStore.columns,
      updatedAt: Date.now(),
    }
    void putCircuitSetup(setup)
  }

  function chooseTrack(chosen: TrackDefinitionV1): void {
    if (!activeKey) return
    ambiguousMatches.value = null
    appliedSharedTrack.value = chosen
    activeTrackId = chosen.id
    circuitGeometryOrigin.value = 'shared'
    applyGeometry(trackDefinitionGeometry(chosen))
    rememberSharedChoice(activeKey, chosen.id)
  }

  function dismissAmbiguous(): void {
    ambiguousMatches.value = null
  }

  function detachFromSharedTrack(): void {
    if (!activeKey || !appliedSharedTrack.value) return
    appliedSharedTrack.value = null
    activeTrackId = null
    // Freeze the currently-applied geometry into a plain local override —
    // scheduleSave already writes lapStore.line/sectorStore.gates verbatim,
    // so simply clearing activeTrackId + re-triggering a save is sufficient;
    // the geometry itself doesn't need to change (it's already what's live).
    scheduleSave()
  }

  watch(
    track,
    (next, prev) => {
      if (next === prev) return
      generation++
      settledTrack = null
      circuitGeometryOrigin.value = 'pending'
      trackKey = next ? circuitKey(next) : null
      activeKey = trackKey
      if (next && trackKey) {
        void restoreFor(next, trackKey, circuitCentroid(next)!)
      } else {
        // No GPS to key by — nothing to restore; allow saves to no-op (guarded
        // by `activeKey` being null in scheduleSave, so this is just clarity).
        ambiguousMatches.value = null
        appliedSharedTrack.value = null
        settledTrack = next
      }
    },
    { immediate: true },
  )

  // Auto-save: mirror line/gates/columns to idb whenever they change, for the
  // circuit active at the time of the change. Debounced so rapid edits (e.g.
  // dragging a gate handle) collapse into one write. A manual edit after a
  // SHARED auto-apply implicitly detaches (§4.4 "adjust, don't detach" case:
  // the edit is saved as this circuit's localOverride from then on) — but
  // `appliedSharedTrack`/the UI banner stays visible until the user explicitly
  // detaches, since the trackId link itself isn't cleared by an edit alone.
  watch(() => lapStore.line, scheduleSave, { deep: true })
  watch(() => sectorStore.gates, scheduleSave, { deep: true })
  watch(() => lapStore.columns, scheduleSave, { deep: true })

  // A restore still reading when the analyzer closes must not apply to
  // whatever is primary by then; a remount must read what was just edited.
  if (getCurrentScope()) {
    onScopeDispose(() => {
      generation++
      void flushSaves()
    })
  }

  return {
    ambiguousMatches,
    chooseTrack,
    dismissAmbiguous,
    appliedSharedTrack,
    detachFromSharedTrack,
    circuitGeometryOrigin,
    circuitRestoreEpoch,
  }
}
