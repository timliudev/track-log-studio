import { defineStore } from 'pinia'
import { ref, watch } from 'vue'
import { COLORMAP_IDS, type ColormapId } from '@/domain/analysis/colormap'
import { looksLikeForcePair } from '@/domain/analysis/ggData'
import {
  loadCharts,
  saveCharts,
  nextChartId,
  type ChartConfig,
} from '@/domain/layout/chartConfigs'

export type XAxis = 'time' | 'distance'

/** Manual comparison alignment, keyed by fileStore id. Timeline offsets use
 * the active X-axis' native unit; map offsets are reserved for Phase 2's map
 * alignment consumer but live in the shared model from Phase 1 onward. */
export interface SessionOffset {
  timeSec: number
  distM: number
  mapX: number
  mapY: number
}

const ZERO_SESSION_OFFSET: Readonly<SessionOffset> = {
  timeSec: 0,
  distM: 0,
  mapX: 0,
  mapY: 0,
}

/** Phase 7 — acceleration/drag test condition: which of the two
 *  `accelTest.ts` searches to run and its parameters. Discriminated union so
 *  the panel/store only ever hold ONE condition's params at a time (switching
 *  type doesn't require clearing unrelated fields — see `setAccelCondition`). */
export type AccelCondition =
  | { kind: 'distance'; distanceM: number; entrySpeedKmh: number }
  | { kind: 'speed'; fromKmh: number; toKmh: number }

/**
 * Chart-card config types + persistence now live in
 * `domain/layout/chartConfigs.ts` (T5 — charts are PERSISTED alongside their
 * grid positions, so a dynamically added chart survives a reload; see that
 * module's doc for the storage shape/validation rules). Re-exported here so
 * existing consumers (TimeSeriesChart/ScatterChart/AnalyzerView) keep
 * importing them from the store, their natural home.
 */
export type {
  ChartConfig,
  TimeSeriesChartConfig,
  ScatterChartConfig,
} from '@/domain/layout/chartConfigs'

/** Transient analyzer UI state. The data itself comes from converterStore. */
export const useAnalyzerStore = defineStore('analyzer', () => {
  const activeFileId = ref<number | null>(null)
  const xAxis = ref<XAxis>('time')
  // T5 — the chart cards (existence + per-chart config) are PERSISTED
  // (tracklogstudio.analyzerCharts.v1), unlike the transient view state below
  // (cursor/zoom/toggles): without this, a reload reset `charts` to the
  // single default chart and reconcileLayout then dropped every other chart
  // card's saved grid position — dynamically added charts silently vanished.
  const charts = ref<ChartConfig[]>(loadCharts())
  // Shared X-axis zoom range across all charts (null = auto / full extent).
  const xRange = ref<{ min: number; max: number } | null>(null)
  // Shared hovered sample index across charts + track map (null = no hover).
  // Owned here (not locally in AnalyzerView) so future cursor-following readouts
  // can subscribe to it; presentational charts still receive it as a prop.
  const cursorIdx = ref<number | null>(null)
  // ⑤/⑥ — the track-map card's own fractional companion to `cursorIdx`:
  // how far (0..1) the map's playback marker has glided from `cursorIdx`
  // toward `cursorIdx + 1` (see domain/analysis/playback.ts). `cursorIdx`
  // itself stays an INTEGER sample index for every OTHER consumer (charts,
  // current-values, lap tables, …) — this is a SEPARATE ref so the map's
  // sub-sample interpolation never leaks into anything that treats
  // `cursorIdx` as "the" sample. Any ordinary `setCursor` call (map hover,
  // chart cursor, lap click) resets this to 0; only playback's
  // `setCursorAt` sets a non-zero value.
  const cursorFrac = ref(0)
  // Transient but store-owned so switching away from the analyzer (which
  // unmounts AnalyzerView) does not reset the user's in-card map view.
  const mapMaximized = ref(false)
  // Separate shared cursor for OVERLAY charts: an index into the shared
  // lap-relative grid (not a session sample index). Overlay charts all build the
  // same grid (same xValues + selected laps + gridPoints), so this index aligns
  // across them — but it's meaningless to timeline charts / the track map, which
  // live in session-index space, hence a distinct ref instead of reusing cursorIdx.
  const overlayCursorIdx = ref<number | null>(null)
  // A9 — unified track-channel control (梁道上色 + 極值標記 merged into one
  // channel-driven control): pick ONE channel, then independently choose to
  // colour the track by it (heatmap, ex-trackColorChannel/#10/#11) and/or mark
  // its local minima/maxima on the map (ex-showCornerSpeed, generalised from
  // speed-only apexes to any channel — see cornerSpeed.ts's
  // detectChannelExtrema). Transient analyzer state like charts/cursor — not
  // persisted (persistence is queue item D). One owner (this group); the
  // heatmap norm and extrema themselves are DERIVED in AnalyzerView, not
  // stored here (same "one owner, derive via computed" rule as cornerApexes
  // used to follow).
  const trackChannel = ref<string | null>(null)
  const trackColormap = ref<ColormapId>(COLORMAP_IDS[0])
  const trackColorEnabled = ref(false)
  const markMinima = ref(false)
  const markMaxima = ref(false)
  // Phase 7 — acceleration/drag test (加速測試): the panel's condition config.
  // Transient like the other analyzer toggles above (not persisted); the
  // RESULT itself is not stored here — it's derived in AnalyzerView from this
  // config + the active session (see accelTest.ts), same "one owner, derive
  // via computed" rule as cornerApexes.
  const accelCondition = ref<AccelCondition>({
    kind: 'distance',
    distanceM: 100,
    entrySpeedKmh: 0,
  })
  // Global multi-session comparison selection. The active file remains the
  // primary session for laps/sectors/deep-dive panels; these ids are OTHER
  // sessions consumed by timeline charts and the existing track overlay.
  // File ids are per-page/transient, so neither this nor offsets are persisted.
  const selectedSessions = ref<number[]>([])
  const sessionOffsets = ref<Record<number, SessionOffset>>({})
  // One past the highest restored id — ids are never reused, so a restored
  // layout/panel-state entry can't collide with a newly added chart's card id.
  let nextId = nextChartId(charts.value)

  // Persist on every chart add/remove/config change (deep: per-chart channel
  // picks and mode toggles mutate in place). Same watch-and-save pattern as
  // settingsStore/drivetrainStore.
  watch(
    charts,
    (next) => {
      saveCharts(next)
    },
    { deep: true },
  )

  function setXRange(range: { min: number; max: number } | null): void {
    xRange.value = range
  }

  /** Back to the full view with no cursor: the zoom range and sample indices
   *  only mean something for the recording they were picked on. */
  function resetViewWindow(): void {
    xRange.value = null
    cursorIdx.value = null
    cursorFrac.value = 0
    overlayCursorIdx.value = null
  }

  // Sync, so a zoom or cursor set right after picking another file sticks.
  // Held in the store so it also runs while AnalyzerView is unmounted.
  watch(activeFileId, resetViewWindow, { flush: 'sync' })

  function setCursor(i: number | null): void {
    cursorIdx.value = i
    // A non-playback cursor move (map hover, chart cursor, lap click) always
    // lands exactly on a whole sample — reset the map's glide fraction so a
    // stale value from a previous playback run never leaks into a plain jump.
    cursorFrac.value = 0
  }

  /** Playback's own setter (`cards/MapCard.vue`'s ▶ loop): sets BOTH the
   *  integer cursor and its fractional companion in one call, so a playback
   *  frame never causes an intermediate render with a stale frac paired to
   *  the new idx (or vice versa). `frac` is clamped to `[0, 1]` and treated
   *  as `0` if non-finite. */
  function setCursorAt(i: number, frac: number): void {
    cursorIdx.value = i
    cursorFrac.value = Number.isFinite(frac) ? Math.max(0, Math.min(1, frac)) : 0
  }

  function setOverlayCursor(i: number | null): void {
    overlayCursorIdx.value = i
  }

  /** Picking a new channel doesn't implicitly change the enabled toggles —
   *  switching from "speed, min-marked" to "RPM" keeps min-marking on, now
   *  for RPM. Matches the task's "pick a channel once, then independently
   *  choose" framing: the channel and the three toggles are orthogonal. */
  function setTrackChannel(name: string | null): void {
    trackChannel.value = name
  }

  function setTrackColormap(id: ColormapId): void {
    trackColormap.value = id
  }

  function setTrackColorEnabled(on: boolean): void {
    trackColorEnabled.value = on
  }

  function setMarkMinima(on: boolean): void {
    markMinima.value = on
  }

  function setMarkMaxima(on: boolean): void {
    markMaxima.value = on
  }

  function setAccelCondition(condition: AccelCondition): void {
    accelCondition.value = condition
  }

  /** Add/remove a file from the global comparison set. */
  function toggleSessionComparison(id: number): void {
    const i = selectedSessions.value.indexOf(id)
    if (i === -1) selectedSessions.value = [...selectedSessions.value, id]
    else selectedSessions.value = selectedSessions.value.filter((x) => x !== id)
  }

  function clearSessionComparisons(): void {
    selectedSessions.value = []
  }

  function sessionOffsetOf(id: number): Readonly<SessionOffset> {
    return sessionOffsets.value[id] ?? ZERO_SESSION_OFFSET
  }

  function nudgeSessionOffset(id: number, axis: keyof SessionOffset, delta: number): void {
    if (!Number.isFinite(delta) || delta === 0) return
    const current = sessionOffsetOf(id)
    sessionOffsets.value = {
      ...sessionOffsets.value,
      [id]: { ...current, [axis]: current[axis] + delta },
    }
  }

  function setSessionOffset(id: number, axis: keyof SessionOffset, value: number): void {
    if (!Number.isFinite(value)) return
    const current = sessionOffsetOf(id)
    sessionOffsets.value = {
      ...sessionOffsets.value,
      [id]: { ...current, [axis]: value },
    }
  }

  function resetSessionOffset(id: number, axis?: keyof SessionOffset): void {
    if (axis) {
      setSessionOffset(id, axis, 0)
      return
    }
    const next = { ...sessionOffsets.value }
    delete next[id]
    sessionOffsets.value = next
  }

  function clearSessionOffsets(): void {
    sessionOffsets.value = {}
  }

  /** Add a new chart. `kind` defaults to 'timeseries' (existing behaviour,
   *  unchanged call sites keep working). For 'scatter', callers may pass an
   *  initial X/Y pick (e.g. AnalyzerView defaulting to TC_Xforce/TC_Yforce
   *  for the friction-circle convenience when those channels exist) — the
   *  store itself doesn't know about sessions/channels.
   *
   *  `equalAspect` defaults to true ONLY when the initial pick is a
   *  force/acceleration pair (see `looksLikeForcePair`) — the classic G-G
   *  friction-circle case, where a true 1:1 data-unit scale is meaningful.
   *  Any other pair (including no pick yet) defaults to auto-ranged axes:
   *  forcing 1:1 on an arbitrary pair (e.g. RPM vs a small-range channel)
   *  squashes the smaller-magnitude axis into a sliver (#5 in the
   *  equal-aspect fix) — the user can still flip it on manually. */
  function addChart(kind?: 'timeseries'): void
  function addChart(kind: 'scatter', initial?: { xChannel?: string | null; yChannel?: string | null }): void
  function addChart(
    kind: ChartConfig['kind'] = 'timeseries',
    initial?: { xChannel?: string | null; yChannel?: string | null },
  ): void {
    if (kind === 'scatter') {
      const xChannel = initial?.xChannel ?? null
      const yChannel = initial?.yChannel ?? null
      charts.value.push({
        kind: 'scatter',
        id: nextId++,
        xChannel,
        yChannel,
        equalAspect: looksLikeForcePair(xChannel, yChannel),
        colorChannel: null,
        includeOutliers: false,
      })
    } else {
      charts.value.push({ kind: 'timeseries', id: nextId++, channels: [] })
    }
  }

  function removeChart(id: number): void {
    charts.value = charts.value.filter((c) => c.id !== id)
  }

  function setChartChannels(id: number, channels: string[]): void {
    const chart = charts.value.find((c) => c.id === id)
    if (chart && chart.kind === 'timeseries') chart.channels = channels
  }

  /** Set a scatter chart's X and/or Y channel (whichever is provided);
   *  omitted sides are left unchanged — mirrors setChartChannels' "only
   *  touch the targeted chart" contract. */
  function setChartXY(id: number, axis: 'x' | 'y', channel: string | null): void {
    const chart = charts.value.find((c) => c.id === id)
    if (!chart || chart.kind !== 'scatter') return
    if (axis === 'x') chart.xChannel = channel
    else chart.yChannel = channel
  }

  /** Toggle a scatter chart's 1:1 axis-scaling setting — persisted alongside
   *  its X/Y channel picks (same "one field, one setter, no-op on the wrong
   *  chart kind" contract as `setChartXY`). */
  function setChartEqualAspect(id: number, equalAspect: boolean): void {
    const chart = charts.value.find((c) => c.id === id)
    if (!chart || chart.kind !== 'scatter') return
    chart.equalAspect = equalAspect
  }

  /** Set (or clear, via `null`) a scatter chart's colour-axis channel — same
   *  "one field, one setter, no-op on the wrong chart kind" contract as
   *  `setChartXY`/`setChartEqualAspect`. */
  function setChartColorChannel(id: number, channel: string | null): void {
    const chart = charts.value.find((c) => c.id === id)
    if (!chart || chart.kind !== 'scatter') return
    chart.colorChannel = channel
  }

  /** B51 — toggle a scatter chart's 3D "include outliers" escape hatch
   *  (false = outlier-robust percentile-clamped axis ranges, true = full
   *  data extent) — same "one field, one setter, no-op on the wrong chart
   *  kind" contract as `setChartXY`/`setChartEqualAspect`. */
  function setChartIncludeOutliers(id: number, includeOutliers: boolean): void {
    const chart = charts.value.find((c) => c.id === id)
    if (!chart || chart.kind !== 'scatter') return
    chart.includeOutliers = includeOutliers
  }

  return {
    activeFileId,
    xAxis,
    charts,
    xRange,
    cursorIdx,
    cursorFrac,
    mapMaximized,
    overlayCursorIdx,
    trackChannel,
    trackColormap,
    trackColorEnabled,
    markMinima,
    markMaxima,
    accelCondition,
    selectedSessions,
    sessionOffsets,
    setXRange,
    resetViewWindow,
    setCursor,
    setCursorAt,
    setOverlayCursor,
    setTrackChannel,
    setTrackColormap,
    setTrackColorEnabled,
    setMarkMinima,
    setMarkMaxima,
    setAccelCondition,
    toggleSessionComparison,
    clearSessionComparisons,
    sessionOffsetOf,
    nudgeSessionOffset,
    setSessionOffset,
    resetSessionOffset,
    clearSessionOffsets,
    addChart,
    removeChart,
    setChartChannels,
    setChartXY,
    setChartEqualAspect,
    setChartColorChannel,
    setChartIncludeOutliers,
  }
})
