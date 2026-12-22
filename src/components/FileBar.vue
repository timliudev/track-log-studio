<script setup lang="ts">
import { computed, ref, shallowRef, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { useFileStore } from '@/stores/fileStore'
import { useAnalyzerStore } from '@/stores/analyzerStore'
import { useLapStore } from '@/stores/lapStore'
import { useLogImport } from '@/composables/useLogImport'
import { useModalDialog } from '@/composables/useModalDialog'
import { prefersReducedMotion } from '@/composables/useFlipAnimation'
import {
  primeOverlayEnter,
  playOverlayTransition,
  OVERLAY_DURATION_MS,
  OVERLAY_EASING,
  REDUCED_MOTION_DURATION_MS,
} from '@/composables/useOverlayMotion'
import { sniff, detectImporter, allImportExtensions, extensionsForImporter } from '@/domain/import/formatDefinitions'
import type { RcnxSessionInfo } from '@/domain/import/rcnx/parseRcnx'
import type { RczSessionInfo } from '@/domain/import/rcz/listRczSessions'
import { extractZipFile, inspectRcnxFile, inspectRczFile } from '@/domain/import/lazyLoaders'
import { filesFromDataTransfer, isFileDrag } from './fileDrop'
import { categoricalColor } from '@/domain/analysis/colorPalette'
import {
  promotePrimarySession,
  toggleIncludedSession,
  type SessionSelectionState,
} from '@/domain/analysis/sessionSelection'
import { buildCompositeSession } from '@/domain/analysis/sessionComposite'
import { LogSession } from '@/domain/model/LogSession'

const props = withDefaults(defineProps<{ analyzerMode?: boolean }>(), {
  analyzerMode: false,
})

const { t, tm, rt } = useI18n()
const fileStore = useFileStore()
const analyzer = useAnalyzerStore()
const lapStore = useLapStore()
const { parseFile } = useLogImport()

function selectionState(): SessionSelectionState {
  return {
    primaryId: analyzer.activeFileId,
    comparisonIds: analyzer.selectedSessions,
  }
}

function applySelection(next: SessionSelectionState): void {
  analyzer.activeFileId = next.primaryId
  analyzer.selectedSessions = next.comparisonIds
}

function isAnalysisSelected(id: number): boolean {
  return id === analyzer.activeFileId || analyzer.selectedSessions.includes(id)
}

function toggleAnalysisFile(id: number): void {
  const prevPrimary = analyzer.activeFileId
  const wasComparison = analyzer.selectedSessions.includes(id)
  const next = toggleIncludedSession(selectionState(), id)
  // Unchecking the PRIMARY itself promotes the first comparison in its place
  // (see toggleIncludedSession) — the promoted recording's own per-lap state
  // needs to become the new primary-facet state, same migration `makePrimary`
  // does below, but with no "fold the old primary back in" half since it's
  // leaving the analysis set entirely, not staying as a comparison (B55).
  if (id === prevPrimary && next.primaryId !== prevPrimary && next.primaryId != null) {
    lapStore.swapPrimarySession(null, next.primaryId)
  }
  // After the swap: see useAnalyzerSelectionSync's ordering note.
  applySelection(next)
  if (wasComparison && !next.comparisonIds.includes(id)) lapStore.clearSessionSelection(id)
}

function makePrimary(id: number): void {
  const prevPrimary = analyzer.activeFileId
  // Swap first: see useAnalyzerSelectionSync's ordering note.
  if (prevPrimary != null) lapStore.swapPrimarySession(prevPrimary, id)
  applySelection(promotePrimarySession(selectionState(), id))
}

/** File input accept list, derived from the importer registry plus .zip. */
const acceptExtensions = computed(() =>
  [...allImportExtensions().map((e) => `.${e}`), '.zip'].join(','),
)

/**
 * Human-readable extension list for the load button's `title` tooltip —
 * SAME registry-derived source as `acceptExtensions`, so the two can never
 * drift apart (B3: the old label hardcoded ".loga / .nmea / .zip" and went
 * stale as more importers were added).
 */
const loadTitle = computed(() =>
  t('fileBar.loadTitle', { exts: [...allImportExtensions().map((e) => `.${e}`), '.zip'].join(', ') }),
)

/** `.ext` string for one importer id, e.g. `dotExt('loga')` -> `.loga`. */
function dotExt(id: string): string {
  return extensionsForImporter(id)
    .map((e) => `.${e}`)
    .join(' / ')
}

/**
 * Format groups shown in the "支援格式" disclosure, each line built from the
 * registry so the extension text can't go stale as importers are added. The
 * grouping itself (which formats count as "ECU" vs "GPS logger / analysis
 * app") is UI taxonomy the registry doesn't encode, so it stays as a small
 * static list here — only the `.ext` strings are derived.
 */
const ecuExt = computed(() => dotExt('loga'))
const gpsFormats = computed(() => [
  { id: 'nmea', ext: dotExt('nmea') },
  { id: 'vbo', ext: dotExt('vbo') },
  { id: 'csv', ext: dotExt('csv') },
  { id: 'rcz', ext: dotExt('rcz') },
  { id: 'xrk', ext: dotExt('xrk') },
  { id: 'rcnx', ext: dotExt('rcnx') },
])

/** Multi-session archives still waiting for a session choice, asked one at a
 *  time: several can arrive in one pick or drop. */
type PendingPick =
  | { kind: 'rcnx'; id: number; file: File; sessions: RcnxSessionInfo[] }
  | { kind: 'rcz'; id: number; file: File; sessions: RczSessionInfo[] }
const pickQueue = shallowRef<PendingPick[]>([])
const currentPick = computed(
  () => pickQueue.value.find((p) => fileStore.files.some((f) => f.id === p.id)) ?? null,
)

function takePick(pick: PendingPick): void {
  pickQueue.value = pickQueue.value.filter((p) => p !== pick)
}

/** Pending .rcnx multi-session choice, shown as a small inline picker. */
const pendingRcnx = computed(() => (currentPick.value?.kind === 'rcnx' ? currentPick.value : null))

/** The session with the most WayPoints — same default as parseRcnx itself. */
function largestSession(sessions: RcnxSessionInfo[]): RcnxSessionInfo {
  return sessions.reduce((best, s) => (s.waypointCount > best.waypointCount ? s : best))
}

async function finishRcnxImport(
  id: number,
  file: File,
  sessionIndex: number,
  sessions: RcnxSessionInfo[],
): Promise<void> {
  try {
    const imp = detectImporter(await sniff(file))
    const importerId = imp?.id ?? 'rcnx'
    const session = await parseFile(
      file,
      importerId,
      (f) => fileStore.setProgress(id, f),
      sessionIndex,
    )
    // F4 phase 1 — multi-session archives keep their full session list + the
    // currently-loaded index on the record (only when there's more than one —
    // see fileStore.completeImport's doc), so a later "切換場次" switch can
    // re-parse the SAME File without re-importing (see switchRcnxSession).
    fileStore.completeImport(id, session, { sessions, sessionIndex })
  } catch (e) {
    fileStore.failImport(id, e instanceof Error ? e.message : String(e))
  }
}

/** F4 phase 1 — file ids currently mid re-parse for a `.rcnx` session switch;
 *  disables that record's switcher and guards against overlapping switches. */
const rcnxSwitching = ref<Set<number>>(new Set())

/** Per-file transient error from a failed session switch, keyed by file id.
 *  A failed switch must NOT corrupt the existing ready record, so this is
 *  surfaced separately rather than routed through `fileStore.failImport`
 *  (which would flip the whole pill to its error state). */
const rcnxSwitchError = ref<Record<number, string>>({})

/** Compact label for one session in the "切換場次" `<select>` — built from
 *  the same `RcnxSessionInfo` fields the import-time picker already shows
 *  (waypoints / duration / lap-data), plus the session's start date/time
 *  (the one field that reliably tells two sessions of the same track apart,
 *  since `trackName` is typically identical across a day's sessions). */
function rcnxSessionLabel(s: RcnxSessionInfo): string {
  const bits: string[] = []
  bits.push(s.startTimeMs !== undefined ? new Date(s.startTimeMs).toLocaleString() : t('fileBar.rcnxPicker.session', { n: s.n }))
  const dur = durationMin(s)
  if (dur !== undefined) bits.push(t('fileBar.rcnxPicker.duration', { m: dur }))
  bits.push(t('fileBar.rcnxPicker.waypoints', { n: s.waypointCount }))
  bits.push(s.hasLapData ? t('fileBar.rcnxPicker.hasLaps') : t('fileBar.rcnxPicker.noLaps'))
  return bits.join(' · ')
}

/**
 * F4 phase 1 — switch which session of an already-imported multi-session
 * `.rcnx` is loaded: re-parse the SAME original File at a different
 * `sessionIndex` and replace the record's LogSession in place (same
 * id/slot/role — analysis selection, colour, comparison membership all stay
 * put). No-op if the record has no switch context, is already showing
 * `sessionIndex`, or a switch for it is already in flight.
 *
 * Composite/merge across sessions (loading two sessions as one continuous
 * recording) is explicitly OUT of scope here — see the F4 phase 2 TODO below.
 */
async function switchRcnxSession(fileId: number, sessionIndex: number): Promise<void> {
  const f = fileStore.files.find((x) => x.id === fileId)
  if (!f || !f.rcnxSessions || f.rcnxSessionIndex === sessionIndex) return
  if (rcnxSwitching.value.has(fileId)) return
  const file = fileStore.getOriginalFile(fileId)
  if (!file) return

  rcnxSwitching.value.add(fileId)
  if (fileId in rcnxSwitchError.value) {
    const next = { ...rcnxSwitchError.value }
    delete next[fileId]
    rcnxSwitchError.value = next
  }
  try {
    const imp = detectImporter(await sniff(file))
    const importerId = imp?.id ?? 'rcnx'
    const session = await parseFile(file, importerId, undefined, sessionIndex)
    const isPrimary = analyzer.activeFileId === fileId
    if (isPrimary) {
      // B55's suppression flag, reused here (see lapStore.ts's doc on
      // `primarySwapPending`): the active session's TRACK identity is about
      // to change, which would otherwise make useLaps.ts's generic
      // file-change watcher wipe the start/finish line + valid-lap bands —
      // but those are track-level/shared, not this ONE record's, so they're
      // kept. Only the lap-index-keyed state below is genuinely invalid.
      lapStore.primarySwapPending = true
    }
    fileStore.replaceSession(fileId, session, sessionIndex)
    if (isPrimary) {
      lapStore.clearSelection()
      lapStore.clearExcluded()
      lapStore.clearPrimaryOffsets()
      analyzer.resetViewWindow()
    } else {
      // Comparison recording: its cross-session selection/manual-exclusion
      // state is keyed by fileId (unlike the primary's), so only ITS entry
      // needs clearing — same call FileBar already makes when a comparison
      // stops being compared (see toggleAnalysisFile above).
      lapStore.clearSessionSelection(fileId)
    }
  } catch (e) {
    rcnxSwitchError.value = { ...rcnxSwitchError.value, [fileId]: e instanceof Error ? e.message : String(e) }
  } finally {
    rcnxSwitching.value.delete(fileId)
  }
}

/**
 * F4 phase 2 — composite segments: unlike `switchRcnxSession` above (which
 * REPLACES a record's session in place), combining picks TWO OR MORE of a
 * multi-session `.rcnx` archive's sessions and registers a brand-new
 * fileStore record holding one continuous `LogSession` — the source record(s)
 * are left completely untouched, so the user can still switch/inspect any
 * single session independently afterwards. This mirrors the SessionMerge/T6
 * convention (`fileStore.addMergedSession` producing a new analyzable/
 * exportable record rather than mutating an existing one — see
 * useSessionMerge.ts's `merge()`) rather than phase 1's in-place replace,
 * since a composite is a genuinely NEW record (not "this same slot, different
 * content") and because the set of segments combined doesn't have to include
 * the record's own currently-loaded session at all. All the actual time-axis/
 * channel-union/lap-counter-seam logic lives in the pure, independently
 * tested `sessionComposite.ts` (see its module doc for exactly how each is
 * handled) — this is just the UI orchestration: re-parse each checked session
 * (same original File, one `parseFile` call per `sessionIndex`, same as
 * `finishRcnxImport`/`switchRcnxSession` above), sort by wall-clock start (not
 * archive order, in case they ever differ), build, then hand off to
 * `fileStore.addMergedSession`. Because it's a brand-new fileStore id, there
 * is no per-file lap-selection state to migrate/clear (unlike
 * `switchRcnxSession`'s `lapStore` cleanup) — a fresh id has never had any.
 */

/** Pending "複合區段" picker: which sessions of a multi-session `.rcnx`
 *  archive (opened from the record at `fileId`) are checked to combine.
 *  Keyed separately from `pendingRcnx` (the import-time single-session
 *  picker) since this operates on an ALREADY-imported ready record. */
const pendingComposite = ref<{ fileId: number; sessions: RcnxSessionInfo[]; selected: Set<number> } | null>(null)
const compositeBusy = ref(false)
const compositeError = ref<string | null>(null)
/** Name of the most recently created composite record — small inline
 *  confirmation, same convention as SessionMergePanel's `mergedName`. */
const compositeResultName = ref<string | null>(null)
watch(
  () => fileStore.files.length,
  (count) => {
    if (count === 0) compositeResultName.value = null
  },
)

function openCompositePicker(fileId: number): void {
  const f = fileStore.files.find((x) => x.id === fileId)
  if (!f || !f.rcnxSessions || f.rcnxSessions.length < 2) return
  compositeError.value = null
  compositeResultName.value = null
  pendingComposite.value = {
    fileId,
    sessions: f.rcnxSessions,
    selected: new Set(f.rcnxSessionIndex !== undefined ? [f.rcnxSessionIndex] : []),
  }
}

function toggleCompositeSession(n: number): void {
  const pending = pendingComposite.value
  if (!pending) return
  const next = new Set(pending.selected)
  if (next.has(n)) next.delete(n)
  else next.add(n)
  pendingComposite.value = { ...pending, selected: next }
}

function cancelCompositePicker(): void {
  pendingComposite.value = null
}

async function combineCompositeSessions(): Promise<void> {
  const pending = pendingComposite.value
  if (!pending || pending.selected.size < 2 || compositeBusy.value) return
  const file = fileStore.getOriginalFile(pending.fileId)
  if (!file) return

  compositeBusy.value = true
  compositeError.value = null
  try {
    const imp = detectImporter(await sniff(file))
    const importerId = imp?.id ?? 'rcnx'
    const chosenNs = [...pending.selected]
    const parsed = await Promise.all(chosenNs.map((n) => parseFile(file, importerId, undefined, n)))

    // Combine in WALL-CLOCK order (real recorded start time), not the archive
    // `n` order the user happened to check them in — n is normally already
    // chronological, but this stays correct even if it ever weren't.
    const ordered = [...parsed].sort((a, b) => {
      const at = a.meta.createdDate?.getTime()
      const bt = b.meta.createdDate?.getTime()
      if (at != null && bt != null) return at - bt
      return 0
    })

    const result = buildCompositeSession(ordered)
    if (!result) {
      compositeError.value = t('fileBar.compositePicker.buildFailed')
      return
    }

    const base = ordered[0]
    const headerInfo: Record<string, string> = { ...base.meta.headerInfo }
    headerInfo.compositeSessionIndexes = chosenNs.slice().sort((a, b) => a - b).join(',')
    headerInfo.compositeSegmentCount = String(chosenNs.length)
    const composite = new LogSession(result.channels, {
      formatId: base.meta.formatId,
      createdDate: base.meta.createdDate,
      headerInfo,
      seamRows: result.seamRows,
    })

    const sourceFile = fileStore.files.find((x) => x.id === pending.fileId)
    const baseName = sourceFile ? sourceFile.name.replace(/\.[^./]+$/, '') : 'session'
    const name = `${baseName}_composite.rcnx`
    fileStore.addMergedSession(name, composite)
    compositeResultName.value = name
    pendingComposite.value = null
  } catch (e) {
    compositeError.value = e instanceof Error ? e.message : String(e)
  } finally {
    compositeBusy.value = false
  }
}

/** Remove an imported file and its local (component-only) rcnx-switch UI
 *  state together, so a later import that happens to reuse the same numeric
 *  id (fileStore ids are never reused in practice, but this stays correct
 *  either way) starts clean. */
function removeFile(id: number): void {
  fileStore.removeFile(id)
  rcnxSwitching.value.delete(id)
  if (id in rcnxSwitchError.value) {
    const next = { ...rcnxSwitchError.value }
    delete next[id]
    rcnxSwitchError.value = next
  }
}

function onRcnxSwitchChange(fileId: number, e: Event): void {
  const target = e.target as HTMLSelectElement
  const n = Number(target.value)
  void switchRcnxSession(fileId, n)
}

/**
 * Import one log file. The importer is chosen by the registry (extension + a
 * content sniff), then all formats parse in the shared worker, selected there
 * by the importer id. `.rcnx` files with more than one session pause here and
 * show a picker instead of parsing immediately.
 */
async function importOne(file: File): Promise<void> {
  const id = fileStore.beginImport(file)
  try {
    const imp = detectImporter(await sniff(file))
    if (!imp) {
      fileStore.failImport(id, t('fileBar.unsupported', { name: file.name }))
      return
    }
    if (imp.id === 'rcnx') {
      const sessions = await inspectRcnxFile(file)
      if (sessions.length > 1) {
        pickQueue.value = [...pickQueue.value, { kind: 'rcnx', id, file, sessions }]
        return
      }
      await finishRcnxImport(id, file, sessions[0]?.n ?? 0, sessions)
      return
    }
    if (imp.id === 'rcz') {
      // A device BACKUP nests many sessions and needs a picker; a plain
      // single-session export (the common case) returns null here and falls
      // straight through to the unchanged direct-parse path below.
      const sessions = await inspectRczFile(file)
      if (sessions) {
        if (sessions.length > 1) {
          pickQueue.value = [...pickQueue.value, { kind: 'rcz', id, file, sessions }]
          return
        }
        if (sessions.length === 1) {
          await finishRczImport(id, file, sessions[0].key)
          return
        }
        fileStore.failImport(id, t('fileBar.rczPicker.empty'))
        return
      }
    }
    const session = await parseFile(file, imp.id, (f) => fileStore.setProgress(id, f))
    fileStore.completeImport(id, session)
  } catch (e) {
    fileStore.failImport(id, e instanceof Error ? e.message : String(e))
  }
}

async function choosePendingSession(n: number): Promise<void> {
  const pending = pendingRcnx.value
  if (!pending) return
  takePick(pending)
  await finishRcnxImport(pending.id, pending.file, n, pending.sessions)
}

function cancelPendingRcnx(): void {
  const pending = pendingRcnx.value
  if (!pending) return
  takePick(pending)
  fileStore.removeFile(pending.id)
}

/** Pending `.rcz` device-backup session choice, shown as a small inline picker. */
const pendingRcz = computed(() => (currentPick.value?.kind === 'rcz' ? currentPick.value : null))

async function finishRczImport(id: number, file: File, sessionKey: string): Promise<void> {
  try {
    const session = await parseFile(
      file,
      'rcz',
      (f) => fileStore.setProgress(id, f),
      undefined,
      sessionKey,
    )
    fileStore.completeImport(id, session)
  } catch (e) {
    fileStore.failImport(id, e instanceof Error ? e.message : String(e))
  }
}

async function choosePendingRczSession(key: string): Promise<void> {
  const pending = pendingRcz.value
  if (!pending) return
  takePick(pending)
  await finishRczImport(pending.id, pending.file, key)
}

function cancelPendingRcz(): void {
  const pending = pendingRcz.value
  if (!pending) return
  takePick(pending)
  fileStore.removeFile(pending.id)
}

/** Expand a .zip into its .loga / .nmea entries as Files ready to import. */
async function importZip(zip: File): Promise<void> {
  // Surface a bad/empty zip as a failed pill rather than a silent no-op.
  const id = fileStore.beginImport(zip)
  let inner: File[]
  try {
    const logs = await extractZipFile(zip)
    if (logs.length === 0) {
      throw new Error(`${zip.name}: no .loga or .nmea file inside the zip`)
    }
    // A Uint8Array is a valid BlobPart at runtime; the lib type is over-narrow.
    inner = logs.map((l) => new File([l.data as BlobPart], l.name))
  } catch (e) {
    fileStore.failImport(id, e instanceof Error ? e.message : String(e))
    return
  }
  fileStore.removeFile(id)
  for (const f of inner) await importOne(f)
}

/**
 * Shared intake path for both the file input's change event and drag-and-drop
 * (#3) — accepts anything Array.from() can iterate (FileList or a plain
 * File[]) so both callers can hand off without extra type gymnastics.
 */
async function onFiles(list: FileList | File[] | null): Promise<void> {
  if (!list || list.length === 0) return
  for (const file of Array.from(list)) {
    if (file.name.toLowerCase().endsWith('.zip')) {
      await importZip(file)
    } else {
      await importOne(file)
    }
  }
}

function onChange(e: Event): void {
  const input = e.target as HTMLInputElement
  onFiles(input.files)
  input.value = ''
}

/**
 * Drag-and-drop import (#3): dropping files anywhere on the FileBar routes
 * them through the SAME `onFiles` intake path as the file input, so .zip
 * expansion + extension filtering (via the registry-derived importer
 * detection in `onFiles`/`importOne`) apply identically either way.
 */
const isDragOver = ref(false)
let dragDepth = 0

function onDragEnter(e: DragEvent): void {
  if (!isFileDrag(e.dataTransfer)) return
  e.preventDefault()
  dragDepth += 1
  isDragOver.value = true
}

function onDragOver(e: DragEvent): void {
  if (!isFileDrag(e.dataTransfer)) return
  // Required so the browser fires `drop` instead of navigating to the file.
  e.preventDefault()
  if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy'
}

function onDragLeave(e: DragEvent): void {
  if (!isFileDrag(e.dataTransfer)) return
  e.preventDefault()
  dragDepth = Math.max(0, dragDepth - 1)
  if (dragDepth === 0) isDragOver.value = false
}

async function onDrop(e: DragEvent): Promise<void> {
  if (!isFileDrag(e.dataTransfer)) return
  e.preventDefault()
  dragDepth = 0
  isDragOver.value = false
  const files = filesFromDataTransfer(e.dataTransfer)
  await onFiles(files)
}

/** Duration in whole minutes for the picker label, or undefined if unknown. */
function durationMin(s: RcnxSessionInfo): number | undefined {
  return s.durationMs !== undefined ? Math.round(s.durationMs / 60000) : undefined
}

/** Duration in whole minutes for an RCZ backup session, or undefined if unknown. */
function rczDurationMin(s: RczSessionInfo): number | undefined {
  return s.durationMs !== undefined ? Math.round(s.durationMs / 60000) : undefined
}

/** `YYYY-MM-DD HH:mm` label for an RCZ backup session's date, or undefined. */
function rczDateLabel(s: RczSessionInfo): string | undefined {
  if (!s.date) return undefined
  const pad = (n: number): string => String(n).padStart(2, '0')
  const d = s.date
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

// ---------------------------------------------------------------------
// B118(b) — the three rcnx/rcz/composite pickers below declare
// `role="dialog" aria-modal="true"` and had a scrim, but none of the
// Escape/focus-trap/focus-restore behaviour that declaration promises (and
// CardMenu.vue, elsewhere in this same app, already closes on Escape — see
// its own B118(a) comment block — so the two looked-alike surfaces used to
// behave differently). `useModalDialog` (composables/useModalDialog.ts) is
// the one place that behaviour now lives; wired identically to all three
// rather than copy-pasted. Each dialog's OWN existing cancel handler
// (`cancelPendingRcnx`/`cancelPendingRcz`/`cancelCompositePicker`, all
// defined above) is passed straight through as `onCancel` — Escape ends up
// meaning EXACTLY what the Cancel button and the already-existing
// scrim-click (`@click.self` in the template, unchanged by this) already
// meant, for each picker.
const rcnxDialogEl = ref<HTMLElement | null>(null)
useModalDialog({
  dialogEl: rcnxDialogEl,
  open: computed(() => pendingRcnx.value !== null),
  onCancel: cancelPendingRcnx,
})
const rczDialogEl = ref<HTMLElement | null>(null)
useModalDialog({
  dialogEl: rczDialogEl,
  open: computed(() => pendingRcz.value !== null),
  onCancel: cancelPendingRcz,
})
const compositeDialogEl = ref<HTMLElement | null>(null)
useModalDialog({
  dialogEl: compositeDialogEl,
  open: computed(() => pendingComposite.value !== null),
  onCancel: cancelCompositePicker,
})

/**
 * Enter/exit animation for all three dialogs — the scrim (the `Transition`'s
 * own target element, `.rcnx-picker-backdrop`) cross-fades while its panel
 * (`.rcnx-picker`, found via `querySelector` rather than a fourth template
 * ref per dialog — there is exactly one per backdrop) scales/rises
 * slightly, consistent with CardMenu's desktop popover treatment (B118(a)) —
 * same duration/easing constants, imported from the same
 * `useOverlayMotion.ts` rather than a second hardcoded copy. `done` is only
 * ever wired to the SCRIM's own transition (not the panel's) so Vue's
 * `:css="false"` contract of "call done exactly once" holds regardless of
 * whether the panel animation is skipped under reduced motion.
 */
function dialogPanel(backdrop: HTMLElement): HTMLElement | null {
  return backdrop.querySelector<HTMLElement>('.rcnx-picker')
}
function onDialogBeforeEnter(el: Element): void {
  const backdrop = el as HTMLElement
  primeOverlayEnter(backdrop, { opacity: '0' })
  if (prefersReducedMotion()) return
  const panel = dialogPanel(backdrop)
  if (panel) primeOverlayEnter(panel, { opacity: '0', transform: 'scale(0.96) translateY(8px)' })
}
function onDialogEnter(el: Element, done: () => void): void {
  const backdrop = el as HTMLElement
  const reduced = prefersReducedMotion()
  const durationMs = reduced ? REDUCED_MOTION_DURATION_MS : OVERLAY_DURATION_MS
  playOverlayTransition(backdrop, { opacity: '1' }, { durationMs, easing: OVERLAY_EASING, onDone: done })
  if (reduced) return
  const panel = dialogPanel(backdrop)
  if (panel) {
    playOverlayTransition(panel, { opacity: '1', transform: 'scale(1) translateY(0)' }, { durationMs, easing: OVERLAY_EASING })
  }
}
function onDialogLeave(el: Element, done: () => void): void {
  const backdrop = el as HTMLElement
  const reduced = prefersReducedMotion()
  const durationMs = reduced ? REDUCED_MOTION_DURATION_MS : OVERLAY_DURATION_MS
  playOverlayTransition(backdrop, { opacity: '0' }, { durationMs, easing: OVERLAY_EASING, onDone: done })
  if (reduced) return
  const panel = dialogPanel(backdrop)
  if (panel) {
    playOverlayTransition(panel, { opacity: '0', transform: 'scale(0.96) translateY(8px)' }, { durationMs, easing: OVERLAY_EASING })
  }
}
</script>

<template>
  <div
    class="filebar"
    :class="{ 'drag-over': isDragOver }"
    @dragenter="onDragEnter"
    @dragover="onDragOver"
    @dragleave="onDragLeave"
    @drop="onDrop"
  >
    <div v-if="isDragOver" class="drop-overlay" aria-hidden="true">
      <span>{{ t('fileBar.dropHint') }}</span>
    </div>

    <label class="load-btn" v-tooltip="loadTitle">
      <input
        type="file"
        name="logfile"
        multiple
        :accept="acceptExtensions"
        class="hidden"
        @change="onChange"
      />
      <span>＋ {{ t('fileBar.load') }}</span>
    </label>

    <details class="sources">
      <summary class="info-btn" v-tooltip="t('fileBar.sources.title')" :aria-label="t('fileBar.sources.title')">ⓘ</summary>
      <div class="sources-panel">
        <p class="src-title">{{ t('fileBar.sources.title') }}</p>

        <p class="src-label">{{ t('fileBar.sources.ecuGroup', { ext: ecuExt }) }}</p>
        <p class="src-label indent">{{ t('fileBar.sources.tested') }}</p>
        <ol class="src-list indent">
          <li v-for="(item, i) in tm('fileBar.sources.testedItems')" :key="`t${i}`">{{ rt(item) }}</li>
        </ol>
        <p class="src-label muted indent">{{ t('fileBar.sources.untested') }}</p>
        <ol class="src-list muted indent">
          <li v-for="(item, i) in tm('fileBar.sources.untestedItems')" :key="`u${i}`">{{ rt(item) }}</li>
        </ol>

        <p class="src-label">{{ t('fileBar.sources.gpsGroup') }}</p>
        <ol class="src-list indent">
          <li v-for="f in gpsFormats" :key="f.id">
            {{ f.ext }} — {{ t(`fileBar.sources.gpsFormat.${f.id}`) }}
          </li>
        </ol>

        <p class="src-label">{{ t('fileBar.sources.zipGroup') }}</p>
        <ol class="src-list indent">
          <li>.zip — {{ t('fileBar.sources.zipDesc') }}</li>
        </ol>
      </div>
    </details>

    <div v-if="fileStore.files.length" class="pills">
      <span
        v-for="f in fileStore.files"
        :key="f.id"
        class="pill"
        :class="{ ready: f.status === 'ready', error: f.status === 'error' }"
      >
        <input
          v-if="props.analyzerMode && f.status === 'ready'"
          class="analysis-check"
          type="checkbox"
          :checked="isAnalysisSelected(f.id)"
          :aria-label="t('fileBar.includeInAnalysis', { name: f.name })"
          :style="{ accentColor: categoricalColor(f.id) }"
          @change="toggleAnalysisFile(f.id)"
        />
        <span
          v-if="props.analyzerMode && f.status === 'ready'"
          class="file-swatch"
          :style="{ background: categoricalColor(f.id) }"
        />
        <button
          v-if="props.analyzerMode && f.status === 'ready'"
          type="button"
          class="pill-name primary-picker"
          :class="{ primary: analyzer.activeFileId === f.id }"
          :title="t('fileBar.makePrimary', { name: f.name })"
          @click="makePrimary(f.id)"
        >
          {{ f.name }}
        </button>
        <span v-else class="pill-name">{{ f.name }}</span>
        <span v-if="props.analyzerMode && analyzer.activeFileId === f.id" class="primary-tag">
          {{ t('fileBar.primary') }}
        </span>
        <!-- B55 — explicit, always-visible "make primary" affordance: the
             pill-name click above is a real trigger too (kept for muscle
             memory), but its ONLY discovery cue was a hover tooltip, which a
             touch device can never show and a mouse user has to stumble into
             (DESIGN.md §8 — discovery must not depend on hover). A star icon
             button next to the name is visible and tappable without hovering
             anything; only shown for non-primary ready files, since a primary
             file already shows the badge above instead. -->
        <button
          v-if="props.analyzerMode && f.status === 'ready' && analyzer.activeFileId !== f.id"
          type="button"
          class="icon-btn make-primary-btn"
          v-tooltip="t('fileBar.makePrimary', { name: f.name })"
          :aria-label="t('fileBar.makePrimary', { name: f.name })"
          @click="makePrimary(f.id)"
        >
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2" />
          </svg>
        </button>
        <span v-if="f.status === 'parsing'" class="pill-meta">{{ Math.round(f.progress * 100) }}%</span>
        <span v-else-if="f.status === 'ready'" class="pill-meta">
          {{ f.formatId }} · {{ t('fileBar.rows', { n: f.rowCount }) }}
        </span>
        <span v-else class="pill-meta err">{{ t('fileBar.error') }}</span>
        <!-- F4 phase 1 — only present for records imported from a
             multi-session .rcnx archive (fileStore only sets `rcnxSessions`
             when there was more than one to begin with). Re-parses the SAME
             original File at a different sessionIndex; see
             switchRcnxSession's doc above. -->
        <span v-if="f.status === 'ready' && f.rcnxSessions" class="rcnx-switch">
          <label class="sr-only" :for="`rcnx-switch-${f.id}`">{{ t('fileBar.rcnxSwitch.label') }}</label>
          <select
            :id="`rcnx-switch-${f.id}`"
            class="rcnx-switch-select"
            :aria-label="t('fileBar.rcnxSwitch.aria', { name: f.name })"
            :disabled="rcnxSwitching.has(f.id)"
            :value="f.rcnxSessionIndex"
            @change="onRcnxSwitchChange(f.id, $event)"
          >
            <option v-for="s in f.rcnxSessions" :key="s.n" :value="s.n">
              {{ rcnxSessionLabel(s) }}
            </option>
          </select>
          <span v-if="rcnxSwitching.has(f.id)" class="rcnx-switch-status">{{ t('fileBar.rcnxSwitch.switching') }}</span>
        </span>
        <span v-if="rcnxSwitchError[f.id]" class="rcnx-switch-err" role="alert">
          {{ t('fileBar.rcnxSwitch.failed', { message: rcnxSwitchError[f.id] }) }}
        </span>
        <!-- F4 phase 2 — "複合區段": only offered alongside the switcher
             above (same gate, ≥2 sessions), opens a checkbox picker to
             combine 2+ of the archive's sessions into one new continuous
             record; see combineCompositeSessions' doc above. -->
        <button
          v-if="f.status === 'ready' && f.rcnxSessions && f.rcnxSessions.length > 1"
          type="button"
          class="icon-btn composite-btn"
          v-tooltip="t('fileBar.compositePicker.open')"
          :aria-label="t('fileBar.compositePicker.open')"
          @click="openCompositePicker(f.id)"
        >
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <rect x="3" y="3" width="12" height="12" rx="2" />
            <rect x="9" y="9" width="12" height="12" rx="2" />
          </svg>
        </button>
        <button type="button" class="pill-x" v-tooltip="t('fileBar.remove')" @click="removeFile(f.id)">×</button>
      </span>
    </div>

    <p v-if="compositeResultName" class="composite-result">
      {{ t('fileBar.compositePicker.done', { name: compositeResultName }) }}
      <button type="button" class="composite-result-dismiss" @click="compositeResultName = null">×</button>
    </p>

    <button
      v-if="fileStore.files.length"
      type="button"
      class="clear-btn"
      @click="fileStore.clearFiles()"
    >
      {{ t('fileBar.clearAll') }}
    </button>

    <!-- B118(b) — `:css="false"` hands the scrim/panel enter+exit to the JS
         hooks defined above (onDialogBeforeEnter/onDialogEnter/onDialogLeave
         — shared verbatim across all three dialogs). Escape-to-close, the
         Tab focus trap, and focus restore-on-close come from
         `useModalDialog` (`rcnxDialogEl` below is that composable's
         returned ref, bound to the `role="dialog"` panel — NOT the scrim).
         `@click.self="cancelPendingRcnx"` on the scrim was already here
         before this change (scrim-click already cancelled — unchanged). -->
    <Transition :css="false" @before-enter="onDialogBeforeEnter" @enter="onDialogEnter" @leave="onDialogLeave">
      <div v-if="pendingRcnx" class="rcnx-picker-backdrop" @click.self="cancelPendingRcnx">
        <div ref="rcnxDialogEl" class="rcnx-picker" role="dialog" aria-modal="true" tabindex="-1">
          <p class="rcnx-picker-title">{{ t('fileBar.rcnxPicker.title', { n: pendingRcnx.sessions.length }) }}</p>
          <p class="rcnx-picker-file">{{ t('fileBar.rcnxPicker.fileLabel') }}: {{ pendingRcnx.file.name }}</p>
          <ul class="rcnx-picker-list">
            <li v-for="s in pendingRcnx.sessions" :key="s.n">
              <button type="button" class="rcnx-session-btn" @click="$event.detail > 1 || choosePendingSession(s.n)">
                <span class="rcnx-session-name">
                  {{ s.trackName || t('fileBar.rcnxPicker.session', { n: s.n }) }}
                  <span v-if="s.n === largestSession(pendingRcnx.sessions).n" class="rcnx-recommended">
                    {{ t('fileBar.rcnxPicker.recommended') }}
                  </span>
                </span>
                <span class="rcnx-session-meta">
                  {{ t('fileBar.rcnxPicker.waypoints', { n: s.waypointCount }) }}
                  <template v-if="durationMin(s) !== undefined">
                    · {{ t('fileBar.rcnxPicker.duration', { m: durationMin(s) }) }}
                  </template>
                  ·
                  {{ s.hasLapData ? t('fileBar.rcnxPicker.hasLaps') : t('fileBar.rcnxPicker.noLaps') }}
                </span>
              </button>
            </li>
          </ul>
          <button type="button" class="rcnx-picker-cancel" @click="cancelPendingRcnx">
            {{ t('fileBar.rcnxPicker.cancel') }}
          </button>
        </div>
      </div>
    </Transition>

    <Transition :css="false" @before-enter="onDialogBeforeEnter" @enter="onDialogEnter" @leave="onDialogLeave">
      <div v-if="pendingRcz" class="rcnx-picker-backdrop" @click.self="cancelPendingRcz">
        <div ref="rczDialogEl" class="rcnx-picker" role="dialog" aria-modal="true" tabindex="-1">
          <p class="rcnx-picker-title">{{ t('fileBar.rczPicker.title', { n: pendingRcz.sessions.length }) }}</p>
          <p class="rcnx-picker-file">{{ t('fileBar.rcnxPicker.fileLabel') }}: {{ pendingRcz.file.name }}</p>
          <ul class="rcnx-picker-list">
            <li v-for="s in pendingRcz.sessions" :key="s.key">
              <button type="button" class="rcnx-session-btn" @click="$event.detail > 1 || choosePendingRczSession(s.key)">
                <span class="rcnx-session-name">
                  {{ rczDateLabel(s) || s.key }}
                </span>
                <span class="rcnx-session-meta">
                  <template v-if="s.lapCount !== undefined">
                    {{ t('fileBar.rczPicker.laps', { n: s.lapCount }) }} ·
                  </template>
                  <template v-if="s.distanceKm !== undefined">
                    {{ t('fileBar.rczPicker.distance', { km: s.distanceKm.toFixed(1) }) }} ·
                  </template>
                  <template v-if="rczDurationMin(s) !== undefined">
                    {{ t('fileBar.rcnxPicker.duration', { m: rczDurationMin(s) }) }}
                  </template>
                </span>
              </button>
            </li>
          </ul>
          <button type="button" class="rcnx-picker-cancel" @click="cancelPendingRcz">
            {{ t('fileBar.rcnxPicker.cancel') }}
          </button>
        </div>
      </div>
    </Transition>

    <!-- F4 phase 2 — "複合區段" checkbox picker (opened from an ALREADY
         imported multi-session record's new composite button above, not the
         import-time pendingRcnx single-pick dialog). -->
    <Transition :css="false" @before-enter="onDialogBeforeEnter" @enter="onDialogEnter" @leave="onDialogLeave">
      <div v-if="pendingComposite" class="rcnx-picker-backdrop" @click.self="cancelCompositePicker">
        <div ref="compositeDialogEl" class="rcnx-picker" role="dialog" aria-modal="true" tabindex="-1">
          <p class="rcnx-picker-title">
            {{ t('fileBar.compositePicker.title', { n: pendingComposite.sessions.length }) }}
          </p>
          <p class="rcnx-picker-file">{{ t('fileBar.compositePicker.hint') }}</p>
          <ul class="rcnx-picker-list">
            <li v-for="s in pendingComposite.sessions" :key="s.n">
              <label class="rcnx-session-check">
                <input
                  type="checkbox"
                  :checked="pendingComposite.selected.has(s.n)"
                  @change="toggleCompositeSession(s.n)"
                />
                <span class="rcnx-session-name">
                  {{ rcnxSessionLabel(s) }}
                </span>
              </label>
            </li>
          </ul>
          <p v-if="compositeError" class="rcnx-switch-err" role="alert">
            {{ t('fileBar.compositePicker.failed', { message: compositeError }) }}
          </p>
          <div class="composite-picker-actions">
            <button type="button" class="rcnx-picker-cancel" @click="cancelCompositePicker">
              {{ t('fileBar.rcnxPicker.cancel') }}
            </button>
            <button
              type="button"
              class="composite-confirm-btn"
              :disabled="pendingComposite.selected.size < 2 || compositeBusy"
              @click="combineCompositeSessions"
            >
              {{
                compositeBusy
                  ? t('fileBar.compositePicker.combining')
                  : t('fileBar.compositePicker.combine', { n: pendingComposite.selected.size })
              }}
            </button>
          </div>
        </div>
      </div>
    </Transition>
  </div>
</template>

<style scoped>
.filebar {
  position: relative;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  padding: 8px calc(var(--space) * 2);
  background: var(--color-surface);
  border-bottom: 1px solid var(--color-border);
}
.filebar.drag-over {
  outline: 2px dashed var(--color-accent);
  outline-offset: -2px;
  background: color-mix(in srgb, var(--color-accent) 6%, var(--color-surface));
}
.drop-overlay {
  position: absolute;
  inset: 0;
  z-index: 50;
  display: flex;
  align-items: center;
  justify-content: center;
  /* Pointer events must pass through so dragenter/dragleave keep firing on
     .filebar underneath as the pointer moves — an overlay that captures
     pointer events itself would cause dragenter/dragleave to fire on ENTER
     into this element too, which is harmless here since it also listens via
     bubbling, but this keeps the overlay purely visual and avoids relying on
     that. */
  pointer-events: none;
  background: color-mix(in srgb, var(--color-accent) 12%, transparent);
  font-weight: 600;
  font-size: var(--text-lg);
  color: var(--color-accent);
}
.load-btn {
  cursor: pointer;
}
.load-btn span {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 5px 12px;
  background: var(--color-accent);
  color: var(--color-accent-text);
  border-radius: var(--radius);
  font-size: var(--text-base);
  white-space: nowrap;
}
.hidden {
  display: none;
}
.sources {
  position: relative;
}
.info-btn {
  cursor: pointer;
  list-style: none;
  font-size: var(--text-xl);
  color: var(--color-text-muted);
  user-select: none;
}
.info-btn::-webkit-details-marker {
  display: none;
}
.info-btn:hover {
  color: var(--color-accent);
}
.sources[open] .info-btn {
  color: var(--color-accent);
}
.sources-panel {
  position: absolute;
  top: calc(100% + 6px);
  left: 0;
  z-index: 30;
  width: min(380px, 86vw);
  max-height: 70vh;
  overflow-y: auto;
  padding: 10px 14px;
  background: var(--color-surface);
  border: 1px solid var(--color-border);
  border-left: 3px solid var(--color-accent);
  border-radius: var(--radius);
  box-shadow: var(--shadow-2);
  font-size: var(--text-md);
}
/* The ⓘ sits well right of the edge, so a panel hung from it ran off a phone
   screen. With .sources static the panel anchors to .filebar instead; `top:
   auto` keeps it just below the button. */
@media (max-width: 640px) {
  .sources {
    position: static;
  }
  .sources-panel {
    top: auto;
    left: 8px;
    right: 8px;
    width: auto;
    margin-top: 6px;
  }
}
.src-title {
  margin: 0 0 6px;
  font-weight: 600;
}
.src-label {
  margin: 8px 0 2px;
  font-weight: 500;
}
.src-label.muted {
  color: var(--color-text-muted);
  font-weight: 400;
}
.src-label.indent {
  margin-left: 0.6em;
}
.src-list {
  margin: 0;
  padding-left: 1.4em;
  line-height: 1.55;
}
.src-list.muted {
  color: var(--color-text-muted);
}
.src-list.indent {
  padding-left: 2em;
}
.pills {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  /* A basis (not 0) so a narrow bar moves the chips to their own row. */
  flex: 1 1 260px;
  min-width: 0;
}
.pill {
  display: inline-flex;
  /* A multi-session record carries more controls than a phone is wide. */
  flex-wrap: wrap;
  max-width: 100%;
  align-items: center;
  gap: 4px;
  padding: 3px 8px;
  border: 1px solid var(--color-border);
  /* Not 999px: a wrapped chip would curve into its own contents. */
  border-radius: 18px;
  font-size: var(--text-md);
  background: var(--color-bg);
}
.pill.ready {
  border-color: var(--color-accent);
}
.pill.error {
  border-color: var(--color-text-muted);
}
.pill-name {
  font-weight: 500;
  max-width: 160px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.analysis-check {
  margin: 0;
  flex: none;
  cursor: pointer;
}
.file-swatch {
  width: 9px;
  height: 9px;
  border-radius: 50%;
  flex: none;
}
.primary-picker {
  padding: 0;
  border: 0;
  background: none;
  color: var(--color-text);
  font: inherit;
  cursor: pointer;
  text-align: left;
}
.primary-picker.primary {
  font-weight: 700;
}
.primary-tag {
  padding: 1px 5px;
  border-radius: 999px;
  background: color-mix(in srgb, var(--color-accent) 15%, transparent);
  color: var(--color-accent);
  font-size: var(--text-xs);
  white-space: nowrap;
}
.make-primary-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: none;
  width: 18px;
  height: 18px;
  padding: 0;
  margin: 0;
  background: none;
  border: 1px solid transparent;
  border-radius: var(--radius);
  color: var(--color-text-muted);
  cursor: pointer;
}
.make-primary-btn svg {
  width: 13px;
  height: 13px;
}
.make-primary-btn:hover {
  color: var(--color-accent);
  border-color: var(--color-border);
}
/* B35 — §8 layer 3: any coarse pointer present (useInputCapabilities.ts's
   capability signal, mirrored onto <html data-any-pointer-coarse> — NOT a
   viewport-width guess) grows this to a comfortable >=44px touch target, same
   convention as DashboardCard.vue's .icon-btn / SessionLapComparison.vue's
   .chart-align button. */
:root[data-any-pointer-coarse] .make-primary-btn {
  width: 44px;
  height: 44px;
}
:root[data-any-pointer-coarse] .make-primary-btn svg {
  width: 20px;
  height: 20px;
}
.pill-meta {
  color: var(--color-text-muted);
  font-size: var(--text-sm);
}
.pill-meta.err {
  color: var(--color-accent);
}
.sr-only {
  position: absolute;
  width: 1px;
  height: 1px;
  padding: 0;
  margin: -1px;
  overflow: hidden;
  clip: rect(0 0 0 0);
  white-space: nowrap;
  border: 0;
}
/* F4 phase 1 — the "切換場次" session switcher, shown only on records
   imported from a multi-session .rcnx. Deliberately compact (a native
   <select>, not a custom widget) so it fits inline in the pill alongside
   every other per-file control. */
.rcnx-switch {
  display: inline-flex;
  align-items: center;
  gap: 4px;
}
.rcnx-switch-select {
  max-width: 140px;
  padding: 1px 3px;
  font: inherit;
  font-size: var(--text-xs);
  color: var(--color-text);
  background: var(--color-bg);
  border: 1px solid var(--color-border);
  border-radius: var(--radius);
}
.rcnx-switch-select:disabled {
  opacity: 0.6;
  cursor: wait;
}
/* B35 — same coarse-pointer touch-target convention as .make-primary-btn:
   a native <select> already gets OS-level touch handling, but a taller box
   keeps the tap target comfortable alongside the pill's other controls. */
:root[data-any-pointer-coarse] .rcnx-switch-select {
  min-height: 32px;
}
.rcnx-switch-status {
  color: var(--color-text-muted);
  font-size: var(--text-xs);
  white-space: nowrap;
}
.rcnx-switch-err {
  color: var(--color-accent);
  font-size: var(--text-xs);
}
.pill-x {
  background: none;
  border: none;
  color: var(--color-text-muted);
  cursor: pointer;
  font-size: var(--text-xl);
  line-height: 1;
  padding: 0 2px;
}
.pill-x:hover {
  color: var(--color-text);
}
.clear-btn {
  background: none;
  border: none;
  color: var(--color-text-muted);
  cursor: pointer;
  font: inherit;
  font-size: var(--text-md);
  padding: 0;
}
.clear-btn:hover {
  color: var(--color-text);
}
.rcnx-picker-backdrop {
  position: fixed;
  inset: 0;
  z-index: 100;
  display: flex;
  align-items: center;
  justify-content: center;
  background: rgba(0, 0, 0, 0.4);
}
.rcnx-picker {
  width: min(420px, 92vw);
  max-height: 80vh;
  overflow-y: auto;
  padding: 16px 18px;
  background: var(--color-surface);
  border: 1px solid var(--color-border);
  border-radius: var(--radius);
  box-shadow: var(--shadow-3);
}
.rcnx-picker-title {
  margin: 0 0 4px;
  font-weight: 600;
}
.rcnx-picker-file {
  margin: 0 0 10px;
  color: var(--color-text-muted);
  font-size: var(--text-base);
  word-break: break-all;
}
.rcnx-picker-list {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.rcnx-session-btn {
  width: 100%;
  display: flex;
  flex-direction: column;
  gap: 2px;
  padding: 8px 10px;
  background: var(--color-bg);
  border: 1px solid var(--color-border);
  border-radius: var(--radius);
  cursor: pointer;
  text-align: left;
  font: inherit;
}
.rcnx-session-btn:hover {
  border-color: var(--color-accent);
}
.rcnx-session-name {
  font-weight: 500;
}
.rcnx-recommended {
  color: var(--color-accent);
  font-weight: 400;
  font-size: var(--text-md);
}
.rcnx-session-meta {
  color: var(--color-text-muted);
  font-size: var(--text-md);
}
.rcnx-picker-cancel {
  margin-top: 12px;
  background: none;
  border: none;
  color: var(--color-text-muted);
  cursor: pointer;
  font: inherit;
  font-size: var(--text-md);
  padding: 0;
}
.rcnx-picker-cancel:hover {
  color: var(--color-text);
}
/* F4 phase 2 — "複合區段" button, sized/styled identically to
   .make-primary-btn (same icon-button convention, incl. the §8 coarse-pointer
   44px growth below). */
.composite-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: none;
  width: 18px;
  height: 18px;
  padding: 0;
  margin: 0;
  background: none;
  border: 1px solid transparent;
  border-radius: var(--radius);
  color: var(--color-text-muted);
  cursor: pointer;
}
.composite-btn svg {
  width: 13px;
  height: 13px;
}
.composite-btn:hover {
  color: var(--color-accent);
  border-color: var(--color-border);
}
:root[data-any-pointer-coarse] .composite-btn {
  width: 44px;
  height: 44px;
}
:root[data-any-pointer-coarse] .composite-btn svg {
  width: 20px;
  height: 20px;
}
.rcnx-session-check {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  padding: 8px 10px;
  background: var(--color-bg);
  border: 1px solid var(--color-border);
  border-radius: var(--radius);
  cursor: pointer;
  font: inherit;
}
.rcnx-session-check:hover {
  border-color: var(--color-accent);
}
.rcnx-session-check input {
  flex: none;
}
.composite-picker-actions {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  margin-top: 12px;
}
.composite-confirm-btn {
  padding: 6px 14px;
  background: var(--color-accent);
  color: var(--color-accent-text);
  border: none;
  border-radius: var(--radius);
  font: inherit;
  font-size: var(--text-base);
  cursor: pointer;
}
.composite-confirm-btn:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}
.composite-result {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  margin: 0 0 0 8px;
  padding: 3px 8px;
  color: var(--color-accent);
  font-size: var(--text-md);
}
.composite-result-dismiss {
  background: none;
  border: none;
  color: inherit;
  cursor: pointer;
  font-size: var(--text-xl);
  line-height: 1;
  padding: 0 2px;
}
</style>
