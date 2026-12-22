<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import type { GpsTrack } from '@/domain/analysis/gpsTrack'
import type { LapLine } from '@/domain/analysis/laps'
import { colormapSwatches, type ColormapId } from '@/domain/analysis/colormap'
import type { TrackOverlayEntry } from '@/domain/analysis/trackOverlay'
import {
  bucketHeatmapSegments,
  clampPanAxis,
  computeCheckeredBand,
  computeFocusFit,
  computeZoomAbout,
  extremumColor,
  firstValidRefPoint,
  mergeBBox,
  metresOffsetToPixelShift,
  projectSamples,
  resolveHighlightSegments,
  type BBox,
  type HighlightSegment,
} from '@/domain/analysis/trackMapGeometry'
import { interpolateSample } from '@/domain/analysis/playback'
import { smoothTrackRange } from '@/domain/analysis/trackSmoothing'
import { fitProjection, type MapProjection } from './projection'
import {
  meanCompositedLuminance,
  parseCssRgb,
  relativeLuminance,
  resolveTrackContrast,
  type Rgb,
  type TrackContrastPalette,
} from '@/domain/analysis/trackContrast'
import {
  buildTrackSampleSpatialIndex,
  nearestIndexedSample,
  resolveTrackHitRadius,
  type TrackSampleSpatialIndex,
} from './trackNearestSample'
import { useInputCapabilities } from '@/composables/useInputCapabilities'
import { isEdgeGestureZone } from '@/domain/layout/edgeGesture'
import { pushSample, estimateVelocity2DPxPerSec, momentumOffsetAt, type PointerSample } from '@/domain/interaction/sheetPhysics'
import { prefersReducedMotion } from '@/composables/useFlipAnimation'
import { useMapBackground } from '@/composables/useMapBackground'
import MapBackgroundControls from './MapBackgroundControls.vue'
import {
  OSM_MAX_ZOOM,
  OSM_MIN_ZOOM,
  TileLruCache,
  computeTileRange,
  findAncestorPlaceholder,
  selectTileZoom,
  tileKey,
  tileXToLon,
  tileYToLat,
  wrapTileX,
} from '@/domain/analysis/mapTiles'

const props = defineProps<{
  track: GpsTrack | null
  cursorIdx: number | null
  /**
   * ⑤/⑥ — the map card's playback glide fraction (0..1, how far from
   * `cursorIdx` toward `cursorIdx + 1`; see `domain/analysis/playback.ts` +
   * `analyzerStore.cursorFrac`). Optional/defaults to 0 so every OTHER
   * caller of `TrackMap` (which never sets this) keeps drawing the marker
   * exactly at `cursorIdx`, unchanged.
   */
  cursorFrac?: number
  line: LapLine | null
  /**
   * Multi-file track-map overlay (賽道地圖多檔疊圖): OTHER loaded sessions'
   * racing lines, drawn faint (see OVERLAY_ALPHA) alongside `track`'s own
   * full-opacity polyline so the active session always reads as the
   * prominent one. Purely visual — no cursor scrub / line-drag / gate-drag
   * hit-testing ever considers these (only `track`'s own px/py feed pointer
   * interactions), so existing map interactions on the active session are
   * unaffected by however many overlays are shown. See useTrackOverlay.ts.
   */
  overlayTracks?: TrackOverlayEntry[]
  /**
   * Selected laps to draw, each as a colored [startIdx, endIdx] segment. An
   * optional `offset` (metres east/north) shifts just that lap's polyline so
   * GNSS-drifted racing lines can be aligned on the map (#9 spatial half).
   */
  highlightLaps?: { startIdx: number; endIdx: number; color: string; offset?: { x: number; y: number } }[]
  /**
   * Cross-file lap selections (`lapStore.selectedAcrossSessions`), already
   * resolved to their OWN session's track by the caller (see
   * `buildComparisonLapHighlights` in domain/analysis/crossSessionLapHighlight.ts)
   * — unlike `highlightLaps`, each entry carries its own `track` because a
   * comparison lap's [startIdx, endIdx] indexes into a DIFFERENT session's
   * samples than `props.track`. Drawn with the same "faint full track +
   * bright segment" weight as `highlightLaps`, so a lap picked from another
   * recording reads identically to a same-file selected lap; the two arrays
   * are simply drawn together (a mixed same-file + cross-file selection is
   * the common "compare 2 laps from 2 different files" case). The `track`
   * itself is always a session already present in `overlayTracks` (a cross-
   * file lap can only be selected from a currently-toggled comparison
   * session), so its faint full polyline is already drawn by the overlay
   * loop above — this only adds the bright emphasized segment on top.
   */
  comparisonLapHighlights?: {
    track: GpsTrack
    startIdx: number
    endIdx: number
    color: string
    offset?: { x: number; y: number }
  }[]
  /**
   * Chart-zoom-follow focus (#7): a session index span to emphasize when the
   * user has narrowed a TIMELINE chart's visible X range, derived by the
   * caller (see `AnalyzerView`'s `focusRange`, already null'd out whenever
   * `highlightLaps` OR `comparisonLapHighlights` is non-empty — lap selection
   * takes precedence, so `focusRange` and either highlight array are never
   * both drawn at once). Rendered via the same "faint full track + bright
   * segment" path as `highlightLaps`, and — when it's a genuine sub-segment —
   * the view auto-fits to its bbox.
   */
  focusRange?: { startIdx: number; endIdx: number } | null
  /**
   * Per-sample normalised value in [0, 1] (NaN where uncoloured) for the track
   * heatmap, or null to draw the plain track. Colours come from {@link colormap}.
   */
  colorValues?: Float64Array | null
  colormap?: ColormapId
  /**
   * Sector gates (A1+A15: auto-detection loads directly as usable gates, no
   * separate suggestion/review step, so every gate is always `confirmed:
   * true` in practice — the flag is kept so a future "just-detected,
   * unedited" visual distinction is trivial to add) — same line shape as the
   * start/finish line, drawn smaller and in a distinct colour so they don't
   * read as another start/finish. Solid + numbered; draggable at either
   * endpoint.
   */
  gates?: { line: LapLine; confirmed: boolean }[]
  /**
   * A9 — unified extrema markers (generalised from the old speed-only corner
   * apexes): numbered markers at a channel's local minima/maxima,
   * colour-graded green (fast/low) -> red (slow/high) by `valueFrac` (0..1,
   * normalised across the SAME lap's own extrema set so the gradient is
   * meaningful regardless of the channel's absolute range). `kind`
   * distinguishes minima from maxima visually (round vs diamond) so both can
   * be shown together without reading as the same marker type. Caller
   * (AnalyzerView) decides when this is populated (single-lap rule).
   */
  extremaMarkers?: {
    lat: number
    lon: number
    value: number
    valueFrac: number
    kind: 'min' | 'max'
    /** `value` pre-formatted for display next to the marker (RaceChrono-style
     *  apex-speed label) — see useTrackExtrema's `formatExtremumValue`. */
    label: string
  }[]
  /**
   * #8 — TrackMap now lives inside a resizable dashboard grid item; whether
   * the canvas fills that item's available height (vs. the fixed 320px used
   * standalone) is entirely a CSS concern (`.track-wrap.fill`/`.track.fill`
   * below) — draw()'s own ResizeObserver already re-measures `cv.clientWidth`/
   * `clientHeight` on every container resize regardless of which mode is
   * active, so no separate JS sizing path is needed here (unlike UPlotChart/
   * GgChart, which read a fixed `height` PROP rather than the DOM element's
   * actual layout size).
   */
  fillHeight?: boolean
  /** Store-owned host state, allowing maximize to survive view unmount/remount. */
  maximized?: boolean
  /**
   * ⑥ (second half) — geometric smoothing amount for the drawn track PATH
   * (not the cursor marker — that's `cursorFrac`/`interpolateSample`,
   * unrelated), `0..1` (see `settingsStore.trackLineSmoothing` /
   * `domain/analysis/trackSmoothing.ts`'s module doc for the full amount
   * contract). Defaults to 0 ("忠實呈現") so every OTHER caller of
   * `TrackMap` (none currently set this — only `MapCard.vue` reads the
   * store setting and forwards it) keeps drawing the exact original chords,
   * unchanged. Applied to the PLAIN (non-heatmap) polyline strokes only —
   * `drawTrackPath`'s casing/inner + non-heat highlight branches,
   * `drawOverlayTracks`, `drawComparisonHighlights` — never to the heatmap-
   * coloured buckets (those are coloured per ORIGINAL sample and would lose
   * that correspondence if resampled) nor to the start/finish line, sector
   * gates, extrema markers, or the cursor marker.
   */
  lineSmoothing?: number
}>()

// Fixed, theme-independent colour for sector gates — distinct from the accent
// red (cursor / start-finish handles) and from the lap-identity palette.
const GATE_COLOR = '#00c2ff'
// Theme-independent flag colours: a map tile may be light even while the app
// uses its dark theme, so UI theme tokens cannot guarantee map contrast.
const START_FINISH_DARK = '#111111'
const START_FINISH_LIGHT = '#ffffff'

// Number of discrete colour buckets: caps strokes per frame regardless of
// sample count, so the heatmap stays as cheap as the plain single-stroke track.
const HEAT_BUCKETS = 32

// Multi-file overlay styling: faint + thin so an overlaid session reads as
// background context, never competing with the active session's full-opacity,
// thicker (2px+) polyline drawn on top of it (see the draw() painter's-order
// comment above the overlay stroke loop).
const OVERLAY_ALPHA = 0.45
const OVERLAY_LINE_WIDTH = 1.5
const emit = defineEmits<{
  cursor: [number | null]
  'update:line': [LapLine]
  /** A confirmed gate's endpoint was dragged: (gate index into `props.gates`, new line). */
  'update:gate': [number, LapLine]
  /** B7 — in-card maximize toggled; lets the host card hide its other body
   *  content (legend/hints/band inputs) while the map fills the card. */
  'update:maximized': [boolean]
}>()

const { t } = useI18n()
const background = useMapBackground()
const alignBackground = ref(false)

// B54 — tile cache/loading state. `tileCache` is capacity-bounded (LRU) so a
// long session panning/zooming across many OSM zoom levels doesn't grow
// without bound; capped entries also stay around as ANCESTOR placeholders
// (see findAncestorPlaceholder below) for tiles at nearby zoom levels, which
// is exactly what keeps the background from flashing blank while zooming.
const TILE_CACHE_CAPACITY = 400
const tileCache = new TileLruCache<HTMLImageElement>(TILE_CACHE_CAPACITY)
// Keys currently queued or in-flight — checked before enqueueing again.
const pendingTiles = new Set<string>()
// Keys that failed to load at least once: never retried (no retry storm) —
// the ancestor-placeholder fallback below covers the visual gap permanently,
// same as a slow/never-arriving tile would.
const failedTiles = new Set<string>()
// Simple FIFO queue + concurrency gate so a viewport with many missing tiles
// doesn't fire them all at once (modest parallelism, in keeping with OSM's
// tile usage policy — browsers cap real concurrency per-origin anyway, but
// this keeps OUR intent explicit and easy to reason about/test).
const MAX_CONCURRENT_TILE_REQUESTS = 6
let activeTileRequests = 0
let tileRequestQueue: { key: string; url: string }[] = []

function pumpTileQueue(): void {
  while (activeTileRequests < MAX_CONCURRENT_TILE_REQUESTS && tileRequestQueue.length > 0) {
    const next = tileRequestQueue.shift()!
    activeTileRequests++
    pendingTiles.add(next.key)
    const image = new Image()
    image.onload = () => {
      tileCache.set(next.key, image)
      pendingTiles.delete(next.key)
      activeTileRequests--
      pumpTileQueue()
      draw()
    }
    image.onerror = () => {
      failedTiles.add(next.key)
      pendingTiles.delete(next.key)
      activeTileRequests--
      pumpTileQueue()
    }
    image.src = next.url
  }
}

// B54 — settle debounce: a fast zoom (many wheel ticks) or drag recomputes
// the needed tile set on every draw(), but only actually ENQUEUES fetches
// once the viewport signature stops changing for TILE_SETTLE_MS (or the
// gesture ends and stops calling draw() at all) — never on every tick.
// Purely-hover-driven redraws (cursor scrub) don't touch this at all: the
// signature comparison below is a no-op whenever the viewport itself hasn't
// moved, so hovering the map never delays or re-triggers a fetch pass.
const TILE_SETTLE_MS = 250
let pendingTileSignature: string | null = null
let tileSettleTimer: ReturnType<typeof setTimeout> | null = null

function scheduleTileFetch(
  kind: string,
  zoomLevel: number,
  x0: number,
  x1: number,
  y0: number,
  y1: number,
  urlFor: (z: number, x: number, y: number) => string,
): void {
  const signature = `${kind}/${zoomLevel}/${x0}/${x1}/${y0}/${y1}`
  if (signature === pendingTileSignature) return
  pendingTileSignature = signature
  if (tileSettleTimer !== null) clearTimeout(tileSettleTimer)
  tileSettleTimer = setTimeout(() => {
    tileSettleTimer = null
    // Drop any not-yet-started requests from a previous (now stale) settle —
    // in-flight ones can't be cancelled but are left to finish (their result
    // still lands in the cache and helps if the viewport has drifted back).
    tileRequestQueue = []
    const max = 2 ** zoomLevel
    for (let y = Math.max(0, y0); y <= Math.min(max - 1, y1); y++) {
      for (let x = x0; x <= x1; x++) {
        const wrappedX = wrapTileX(x, zoomLevel)
        const key = tileKey(kind, zoomLevel, wrappedX, y)
        if (tileCache.has(key) || pendingTiles.has(key) || failedTiles.has(key)) continue
        tileRequestQueue.push({ key, url: urlFor(zoomLevel, wrappedX, y) })
      }
    }
    pumpTileQueue()
  }, TILE_SETTLE_MS)
}

/** Draw geo-referenced OSM/Mapbox tiles before every canvas overlay. Missing
 * tiles fall back to the nearest cached lower-zoom ANCESTOR tile, cropped and
 * stretched to fill the cell — the standard "coarser tile scaled up while the
 * exact one loads" placeholder, so zooming never flashes to blank — and new
 * fetches are only enqueued once the viewport settles (see scheduleTileFetch)
 * rather than on every wheel tick. Tile loads redraw on completion; keys are
 * never persisted or sent anywhere except the selected provider's own tile
 * request. */
function drawTileBackground(ctx: CanvasRenderingContext2D, base: MapProjection, zView: number, tx: number, ty: number, w: number, h: number): void {
  const kind = background.settings.value.kind
  const apiKey = background.settings.value.satelliteApiKey
  if (kind !== 'osm' && (kind !== 'satellite' || !apiKey)) return
  const corners = [base.toGeo((0 - tx) / zView, (0 - ty) / zView), base.toGeo((w - tx) / zView, (h - ty) / zView)]
  const lonSpan = Math.abs(corners[1].lon - corners[0].lon) || 0.001
  const zoomLevel = selectTileZoom(w, lonSpan, OSM_MIN_ZOOM, OSM_MAX_ZOOM)
  const { x0, x1, y0, y1 } = computeTileRange(zoomLevel, corners[0].lon, corners[0].lat, corners[1].lon, corners[1].lat)
  const max = 2 ** zoomLevel

  const urlFor = (z: number, x: number, y: number): string =>
    kind === 'osm'
      ? `https://tile.openstreetmap.org/${z}/${x}/${y}.png`
      : `https://api.mapbox.com/styles/v1/mapbox/satellite-v9/tiles/256/${z}/${x}/${y}?access_token=${encodeURIComponent(apiKey)}`
  scheduleTileFetch(kind, zoomLevel, x0, x1, y0, y1, urlFor)

  for (let y = Math.max(0, y0); y <= Math.min(max - 1, y1); y++) for (let x = x0; x <= x1; x++) {
    const wrappedX = wrapTileX(x, zoomLevel)
    const cacheKey = tileKey(kind, zoomLevel, wrappedX, y)
    const nw = base.toPixel(tileYToLat(y, zoomLevel), tileXToLon(x, zoomLevel))
    const se = base.toPixel(tileYToLat(y + 1, zoomLevel), tileXToLon(x + 1, zoomLevel))
    const dx = nw.x * zView + tx
    const dy = nw.y * zView + ty
    const dw = (se.x - nw.x) * zView
    const dh = (se.y - nw.y) * zView

    const image = tileCache.get(cacheKey)
    if (image) {
      ctx.drawImage(image, dx, dy, dw, dh)
      continue
    }
    // Not loaded yet (or failed) — draw the nearest cached ancestor tile's
    // covering sub-region, scaled up, so this cell never goes blank.
    const placeholder = findAncestorPlaceholder(zoomLevel, wrappedX, y, (az, ax, ay) => tileCache.has(tileKey(kind, az, ax, ay)))
    if (!placeholder) continue
    const ancestorImage = tileCache.get(tileKey(kind, placeholder.z, placeholder.x, placeholder.y))
    if (!ancestorImage) continue
    ctx.drawImage(ancestorImage, placeholder.srcX, placeholder.srcY, placeholder.srcSize, placeholder.srcSize, dx, dy, dw, dh)
  }
}

function drawImageBackground(ctx: CanvasRenderingContext2D, w: number, h: number): void {
  if (background.settings.value.kind !== 'image' || !background.image.value) return
  const image = background.image.value
  const a = background.settings.value.alignment
  const factor = Math.min(w / image.naturalWidth, h / image.naturalHeight) * a.scale
  const iw = image.naturalWidth * factor
  const ih = image.naturalHeight * factor
  ctx.drawImage(image, (w - iw) / 2 + a.x, (h - ih) / 2 + a.y, iw, ih)
}

// B30b(b) — capability-driven hit-radius (see trackNearestSample.ts's doc);
// `anyPointerCoarse` is already read live elsewhere via App.vue's single
// top-level useInputCapabilities() call (which mirrors it onto <html
// data-any-pointer-coarse> for CSS), but the hit-test below needs the actual
// JS boolean, not just a CSS hook, so this component reads its own reactive
// copy the normal composable way.
const { anyPointerCoarse } = useInputCapabilities()

const canvas = ref<HTMLCanvasElement | null>(null)
const cursorCanvas = ref<HTMLCanvasElement | null>(null)
let ro: ResizeObserver | null = null
let themeObserver: MutationObserver | null = null

const CONTRAST_SAMPLE_SIZE = 24
let contrastSampleCanvas: HTMLCanvasElement | null = null
let contrastCache: { key: string; palette: TrackContrastPalette } | null = null

/** Sample only the local uploaded image on a tiny dedicated canvas. OSM and
 * satellite tiles are intentionally never read: their cross-origin pixels
 * would taint the renderer canvas and make getImageData throw. */
function sampleLocalBackgroundLuminance(image: HTMLImageElement, w: number, h: number, fallback: Rgb): number | null {
  try {
    const cv = contrastSampleCanvas ??= document.createElement('canvas')
    cv.width = CONTRAST_SAMPLE_SIZE
    cv.height = CONTRAST_SAMPLE_SIZE
    const ctx = cv.getContext('2d', { willReadFrequently: true })
    if (!ctx || image.naturalWidth <= 0 || image.naturalHeight <= 0 || w <= 0 || h <= 0) return null
    ctx.clearRect(0, 0, CONTRAST_SAMPLE_SIZE, CONTRAST_SAMPLE_SIZE)
    ctx.fillStyle = `rgb(${fallback[0]}, ${fallback[1]}, ${fallback[2]})`
    ctx.fillRect(0, 0, CONTRAST_SAMPLE_SIZE, CONTRAST_SAMPLE_SIZE)
    const alignment = background.settings.value.alignment
    const factor = Math.min(w / image.naturalWidth, h / image.naturalHeight) * alignment.scale
    const scaleX = CONTRAST_SAMPLE_SIZE / w
    const scaleY = CONTRAST_SAMPLE_SIZE / h
    const iw = image.naturalWidth * factor
    const ih = image.naturalHeight * factor
    ctx.drawImage(
      image,
      ((w - iw) / 2 + alignment.x) * scaleX,
      ((h - ih) / 2 + alignment.y) * scaleY,
      iw * scaleX,
      ih * scaleY,
    )
    return meanCompositedLuminance(ctx.getImageData(0, 0, CONTRAST_SAMPLE_SIZE, CONTRAST_SAMPLE_SIZE).data, fallback)
  } catch {
    // Defensive fallback for unexpected image origins/decoder failures. The
    // opposite-colour casing still guarantees visibility without pixel reads.
    return null
  }
}

function backgroundTrackContrast(w: number, h: number): TrackContrastPalette {
  const kind = background.settings.value.kind
  const fallback = parseCssRgb(cssVar('--color-bg')) ?? [128, 128, 128]
  const alignment = background.settings.value.alignment
  const image = background.image.value
  const key = [kind, w, h, fallback.join(','), image?.src ?? '', alignment.x, alignment.y, alignment.scale].join('|')
  if (contrastCache?.key === key) return contrastCache.palette
  const sampled = kind === 'image' && image ? sampleLocalBackgroundLuminance(image, w, h, fallback) : null
  const palette = resolveTrackContrast(kind, sampled, relativeLuminance(fallback))
  contrastCache = { key, palette }
  return palette
}

// Projected pixel coords per sample (NaN where no fix); recomputed on draw.
let px: Float64Array | null = null
let py: Float64Array | null = null
let sampleIndex: TrackSampleSpatialIndex | null = null
// The projection used by the last draw(); shared with line hit-testing/dragging.
// This is the *view* projection (base fit composed with the zoom/pan below), so
// hit-testing and dragging happen in the same on-screen coordinate frame.
let projection: MapProjection | null = null

// ⑥ (second half) — smoothing cache for the ACTIVE track's full plain path
// (drawTrackPath's non-heat branches, `[0, n-1]` — the big one, up to a
// whole session's sample count). `draw()` recomputes `px`/`py` from scratch
// via `projectSamples` on EVERY call, but several of its own watch()es below
// (gates/extremaMarkers/highlightLaps/line/background/colorValues…) fire a
// full `draw()` without the view projection or track set actually changing —
// re-running the Catmull-Rom spline over the whole session on each of those
// would be pure waste. Keyed on the plain values that actually determine the
// projected pixels (object identity for track/overlayTracks — reference
// equality is exactly what the `watch()`es below already treat as "did this
// change" — plus the numeric view transform/canvas size/amount), NOT on
// `px`/`py` array identity (those are always a fresh allocation, so identity
// would never hit). A cursor-only redraw never reaches this at all — see
// `scheduleDraw`/`drawInteractionOverlay`, which repaint a SEPARATE canvas
// and never call `draw()` — so playback costs nothing extra here either.
let activeSmoothCache: {
  track: GpsTrack | null
  overlayTracks: TrackOverlayEntry[] | undefined
  z: number
  tx: number
  ty: number
  w: number
  h: number
  n: number
  amount: number
  x: Float64Array
  y: Float64Array
} | null = null

/** Resolves (from cache, or freshly computed) the active track's smoothed
 *  full-path pixels. `amount <= 0` skips the cache entirely and returns
 *  `px`/`py` verbatim — matching `smoothTrackRange`'s own "0 = zero-cost
 *  passthrough" contract, so the default (smoothing off) never touches this
 *  cache machinery at all. */
function smoothedActivePath(
  px: Float64Array,
  py: Float64Array,
  n: number,
  amount: number,
  track: GpsTrack | null,
  overlayTracks: TrackOverlayEntry[] | undefined,
  z: number,
  tx: number,
  ty: number,
  w: number,
  h: number,
): { x: Float64Array; y: Float64Array } {
  const seamRows = track?.seamRows
  if (amount <= 0 && !seamRows) return { x: px, y: py }
  const c = activeSmoothCache
  if (
    c &&
    c.track === track &&
    c.overlayTracks === overlayTracks &&
    c.z === z &&
    c.tx === tx &&
    c.ty === ty &&
    c.w === w &&
    c.h === h &&
    c.n === n &&
    c.amount === amount
  ) {
    return { x: c.x, y: c.y }
  }
  const sm = smoothTrackRange(px, py, 0, n - 1, amount, seamRows)
  activeSmoothCache = { track, overlayTracks, z, tx, ty, w, h, n, amount, x: sm.x, y: sm.y }
  return sm
}

// View transform on top of the base fit: screen = base * zoom + (panX, panY).
// Zoom/pan let the user inspect the track like a map; the base fit (projection.ts)
// stays the zoom-1 / pan-0 reference. Kept as refs so the reset button can react.
const zoom = ref(1)
const panX = ref(0)
const panY = ref(0)
const MIN_ZOOM = 1
const MAX_ZOOM = 24
// Base-pixel bbox of the fitted track + last canvas size, captured each draw and
// used to clamp panning so the track can't be dragged completely off-screen.
let baseMinX = NaN
let baseMaxX = NaN
let baseMinY = NaN
let baseMaxY = NaN
let lastW = 0
let lastH = 0
// Base-pixel bbox of the CURRENT focusRange span (#7), captured alongside the
// full-track bbox each draw; used to auto-fit the view (see watch below).
// NaN when there's no focus range or it has no valid fixes.
let focusMinX = NaN
let focusMaxX = NaN
let focusMinY = NaN
let focusMaxY = NaN

const showReset = computed(() => zoom.value !== 1 || panX.value !== 0 || panY.value !== 0)

// "Maximize" — in-card (B7: works identically on desktop and mobile, unlike
// the old mobile-only fullscreen-overlay design). The map itself stays in
// place in the DOM (no Teleport): toggling only flips this local `maximized`
// flag, which is emitted upward so the HOST card (AnalyzerView's "map"
// DashboardCard) can hide its OTHER body content (heatmap legend, line hint,
// lap count/reset, lap-time/lap-distance band inputs) while active. With
// those siblings gone, `.track-wrap.fill`'s existing `flex: 1 1 0` (see the
// `.fill` rule below) simply expands to consume the whole card body — no
// special "maximized" positioning/sizing CSS is needed for the map itself,
// and the ResizeObserver already wired up in onMounted below keeps firing/
// redrawing as that flex-driven size change happens. Still purely local UI
// state (no analyzerStore/grid-layout involvement) beyond the one emitted
// event a host may listen to.
const maximized = ref(props.maximized ?? false)
function toggleMaximize(): void {
  maximized.value = !maximized.value
}
function onMaximizedKeydown(e: KeyboardEvent): void {
  if (e.key === 'Escape' && maximized.value) maximized.value = false
}
watch(maximized, (isMax) => emit('update:maximized', isMax))
watch(() => props.maximized, (isMax) => {
  if (isMax != null && isMax !== maximized.value) maximized.value = isMax
})

const PAD = 16
// Visible endpoint radius and a larger touch-friendly hit radius (~44px target).
const HANDLE_R = 8
const HANDLE_HIT = 22

function cssVar(name: string): string {
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim() || '#888'
}

// ── draw() steps ─────────────────────────────────────────────────────────
// draw() (below, at the bottom of this section) is the orchestrator: it
// projects the active + overlay tracks via the pure helpers imported from
// trackMapGeometry.ts, then calls these small, single-purpose canvas-drawing
// steps in painter's-order (overlay tracks -> active path -> lap highlights
// -> comparison highlights -> start/finish line -> gates -> extrema markers
// -> cursor). Each step owns exactly one visual element from the original
// god-function; none of them read component state directly (only their
// arguments), so they stay easy to reason about independent of draw()'s own
// zoom/pan/canvas bookkeeping.

/** DPR-aware canvas frame setup: resizes the backing store to match the CSS
 *  size at devicePixelRatio, resets the transform, and clears. Returns the
 *  CSS (logical) width/height draw() continues to work in. */
function setupCanvasFrame(cv: HTMLCanvasElement, ctx: CanvasRenderingContext2D): { w: number; h: number } {
  const dpr = window.devicePixelRatio || 1
  const w = cv.clientWidth
  const h = cv.clientHeight
  cv.width = Math.round(w * dpr)
  cv.height = Math.round(h * dpr)
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
  ctx.clearRect(0, 0, w, h)
  return { w, h }
}

/** Composes the base (zoom-1 / pan-0) fit with the current zoom/pan into the
 *  view projection used for drawing AND line/gate hit-testing/dragging. */
function composeViewProjection(base: MapProjection, z: number, tx: number, ty: number): MapProjection {
  return {
    toPixel(lat, lon) {
      const p = base.toPixel(lat, lon)
      return { x: p.x * z + tx, y: p.y * z + ty }
    },
    toGeo(sx, sy) {
      return base.toGeo((sx - tx) / z, (sy - ty) / z)
    },
  }
}

/** Strokes the polyline over sample range [lo, hi] (inclusive), breaking the
 *  path across gaps (NaN) so missing fixes don't draw bogus connectors.
 *  (dx, dy) is a constant pixel shift applied to this stroke (#9 lap offset). */
function drawPlainSegment(
  ctx: CanvasRenderingContext2D,
  px: Float64Array,
  py: Float64Array,
  lo: number,
  hi: number,
  dx = 0,
  dy = 0,
): void {
  ctx.beginPath()
  let on = false
  for (let i = lo; i <= hi; i++) {
    if (Number.isNaN(px[i])) {
      on = false
      continue
    }
    if (!on) {
      ctx.moveTo(px[i] + dx, py[i] + dy)
      on = true
    } else {
      ctx.lineTo(px[i] + dx, py[i] + dy)
    }
  }
  ctx.stroke()
}

/** Strokes [lo, hi) segment-by-segment, gradient-coloured by `colorVals` via
 *  {@link bucketHeatmapSegments} — bounded to at most `swatches.length`
 *  strokes regardless of sample count. A segment is skipped if either
 *  endpoint is a gap (NaN px) or has no colour (NaN value): folded into one
 *  NaN rule by masking `colorVals` with any pixel gap before bucketing. */
function drawHeatmapSegment(
  ctx: CanvasRenderingContext2D,
  px: Float64Array,
  py: Float64Array,
  colorVals: Float64Array,
  swatches: string[],
  lo: number,
  hi: number,
  width: number,
  dx = 0,
  dy = 0,
  seamRows?: readonly number[],
): void {
  const masked = new Float64Array(colorVals.length)
  for (let i = 0; i < colorVals.length; i++) {
    masked[i] = Number.isNaN(px[i]) ? NaN : colorVals[i]
  }
  const buckets = bucketHeatmapSegments(masked, lo, hi, swatches.length)
  ctx.lineWidth = width
  for (let b = 0; b < swatches.length; b++) {
    const seg = buckets[b]
    if (seg.length === 0) continue
    ctx.strokeStyle = swatches[b]
    ctx.beginPath()
    for (const i of seg) {
      if (seamRows?.includes(i + 1)) continue // F4: not a travelled segment
      ctx.moveTo(px[i] + dx, py[i] + dy)
      ctx.lineTo(px[i + 1] + dx, py[i + 1] + dy)
    }
    ctx.stroke()
  }
}

/** Multi-file overlay: strokes every OTHER session's track, faint (see
 *  OVERLAY_ALPHA/OVERLAY_LINE_WIDTH). Always called BEFORE anything
 *  belonging to the active session — painter's-order keeps the active track
 *  (and its heatmap/highlight/start-finish/gates/extrema/cursor) drawn on
 *  top, so it always reads as the prominent one regardless of how many
 *  overlays are on. ⑥ — each overlay's own polyline is smoothed the same way
 *  as the active track's (see `smoothTrackRange`'s module doc); `amount`
 *  0 is the module's own zero-cost passthrough, so this is a no-op by
 *  default. */
function drawOverlayTracks(
  ctx: CanvasRenderingContext2D,
  overlays: {
    color: string
    xs: Float64Array
    ys: Float64Array
    offset?: { x: number; y: number }
    seamRows?: readonly number[]
  }[],
  pixelShift: (off?: { x: number; y: number }) => [number, number],
  amount: number,
): void {
  for (const { color, xs, ys, offset, seamRows } of overlays) {
    const [dx, dy] = pixelShift(offset)
    const sm = smoothTrackRange(xs, ys, 0, xs.length - 1, amount, seamRows)
    ctx.save()
    ctx.globalAlpha = OVERLAY_ALPHA
    ctx.strokeStyle = color
    ctx.lineWidth = OVERLAY_LINE_WIDTH
    drawPlainSegment(ctx, sm.x, sm.y, 0, sm.x.length - 1, dx, dy)
    ctx.restore()
  }
}

/** Full-track polyline. With no selection it's the normal muted track (or
 *  the heatmap if active); with a selection (same-file OR cross-file) it's
 *  drawn faint (border color) for context and the selected laps stand out,
 *  per "only show selected laps". ⑥ — the PLAIN branches (casing/inner and
 *  the muted-context stroke) draw the SMOOTHED path (`smPx`/`smPy`, already
 *  resolved by `draw()` — cached there so this function never re-runs the
 *  spline itself); the heatmap branch keeps drawing the RAW `px`/`py` (per-
 *  bucket colour is tied to the original sample index, so it's never
 *  resampled — see this component's `lineSmoothing` prop doc). */
function drawTrackPath(
  ctx: CanvasRenderingContext2D,
  px: Float64Array,
  py: Float64Array,
  smPx: Float64Array,
  smPy: Float64Array,
  n: number,
  heat: boolean,
  anySelection: boolean,
  colorVals: Float64Array | null | undefined,
  swatches: string[],
  contrast: TrackContrastPalette,
  seamRows?: readonly number[],
): void {
  if (heat && !anySelection && colorVals) {
    drawHeatmapSegment(ctx, px, py, colorVals, swatches, 0, n - 1, 2.5, 0, 0, seamRows)
  } else if (!heat && !anySelection) {
    // Opposite-colour casing makes the line survive mixed imagery: the inner
    // stroke is visible on the dominant background, while the wider outer
    // stroke remains visible wherever brightness flips underneath it.
    ctx.strokeStyle = contrast.casing
    ctx.lineWidth = 5
    drawPlainSegment(ctx, smPx, smPy, 0, smPx.length - 1)
    ctx.strokeStyle = contrast.inner
    ctx.lineWidth = 2.5
    drawPlainSegment(ctx, smPx, smPy, 0, smPx.length - 1)
  } else {
    ctx.strokeStyle = cssVar(anySelection ? '--color-border' : '--color-text-muted')
    ctx.lineWidth = 2
    drawPlainSegment(ctx, smPx, smPy, 0, smPx.length - 1)
  }
}

/** Selected laps (or the focus segment): each [startIdx, endIdx] span,
 *  thicker. Heatmap-coloured by value when a heatmap channel is chosen, else
 *  its identity color (lap colour, or the accent colour for a focus range).
 *  ⑥ — the non-heat branch smooths just its own [lo, hi] span (a small
 *  fraction of a full session, so recomputed straight from `px`/`py` on
 *  every draw() without a dedicated cache — see the active-path cache in
 *  `draw()` for the case that DOES need one). */
function drawLapHighlights(
  ctx: CanvasRenderingContext2D,
  laps: HighlightSegment[],
  px: Float64Array,
  py: Float64Array,
  n: number,
  heat: boolean,
  colorVals: Float64Array | null | undefined,
  swatches: string[],
  pixelShift: (off?: { x: number; y: number }) => [number, number],
  amount: number,
  seamRows?: readonly number[],
): void {
  for (const lap of laps) {
    const lo = Math.max(0, Math.min(lap.startIdx, lap.endIdx))
    const hi = Math.min(n - 1, Math.max(lap.startIdx, lap.endIdx))
    const [dx, dy] = pixelShift(lap.offset)
    if (heat && colorVals) {
      drawHeatmapSegment(ctx, px, py, colorVals, swatches, lo, hi, 3, dx, dy, seamRows)
    } else {
      const sm = smoothTrackRange(px, py, lo, hi, amount, seamRows)
      ctx.strokeStyle = lap.color
      ctx.lineWidth = 3
      drawPlainSegment(ctx, sm.x, sm.y, 0, sm.x.length - 1, dx, dy)
    }
  }
}

/** Cross-file selected laps: same visual weight (3px, identity color) as
 *  drawLapHighlights, but projected from EACH entry's OWN track rather than
 *  the active track's px/py. Never heatmap-coloured — the active heatmap
 *  channel's data belongs to the PRIMARY session, not a comparison one, so
 *  identity color is always used (matching how drawOverlayTracks also
 *  ignores the heatmap). ⑥ — projects its own [lo, hi] span into a local
 *  px/py pair (NaN where `!valid`, same contract every other draw helper
 *  uses) and smooths that, same as `drawLapHighlights`'s non-heat branch. */
function drawComparisonHighlights(
  ctx: CanvasRenderingContext2D,
  highlights: {
    track: GpsTrack
    startIdx: number
    endIdx: number
    color: string
    offset?: { x: number; y: number }
  }[],
  base: MapProjection,
  z: number,
  tx: number,
  ty: number,
  pixelShift: (off?: { x: number; y: number }) => [number, number],
  amount: number,
): void {
  for (const hl of highlights) {
    const hn = hl.track.valid.length
    const lo = Math.max(0, Math.min(hl.startIdx, hl.endIdx))
    const hi = Math.min(hn - 1, Math.max(hl.startIdx, hl.endIdx))
    if (hi < lo) continue
    const [dx, dy] = pixelShift(hl.offset)
    const len = hi - lo + 1
    const hpx = new Float64Array(len)
    const hpy = new Float64Array(len)
    for (let i = lo; i <= hi; i++) {
      if (!hl.track.valid[i]) {
        hpx[i - lo] = NaN
        hpy[i - lo] = NaN
        continue
      }
      const p = base.toPixel(hl.track.lat[i], hl.track.lon[i])
      hpx[i - lo] = p.x * z + tx
      hpy[i - lo] = p.y * z + ty
    }
    const sm = smoothTrackRange(hpx, hpy, 0, len - 1, amount)
    ctx.strokeStyle = hl.color
    ctx.lineWidth = 3
    drawPlainSegment(ctx, sm.x, sm.y, 0, sm.x.length - 1, dx, dy)
  }
}

/** Start/finish line + draggable endpoints. Drawn as a checkered-flag band
 *  (the universal start/finish marker) in fixed black/white so it remains
 *  legible against either light or dark map imagery, independently of the
 *  app theme. The band's polygon geometry itself comes from
 *  computeCheckeredBand (trackMapGeometry.ts); this only fills/strokes it. */
function drawStartFinishLine(ctx: CanvasRenderingContext2D, proj: MapProjection, line: LapLine | null | undefined): void {
  if (!line) return
  const a = proj.toPixel(line.a.lat, line.a.lon)
  const b = proj.toPixel(line.b.lat, line.b.lon)
  const dark = START_FINISH_DARK
  const light = START_FINISH_LIGHT

  const SQ = 6 // target checker square size (px)
  const band = computeCheckeredBand(a, b, SQ)
  if (band) {
    for (const square of band.squares) {
      ctx.fillStyle = square.dark ? dark : light
      ctx.beginPath()
      ctx.moveTo(...square.corners[0])
      ctx.lineTo(...square.corners[1])
      ctx.lineTo(...square.corners[2])
      ctx.lineTo(...square.corners[3])
      ctx.closePath()
      ctx.fill()
    }
    // Outline so the band stays delineated against either theme background.
    ctx.strokeStyle = dark
    ctx.lineWidth = 1.5
    ctx.beginPath()
    ctx.moveTo(...band.outline[0])
    ctx.lineTo(...band.outline[1])
    ctx.lineTo(...band.outline[2])
    ctx.lineTo(...band.outline[3])
    ctx.closePath()
    ctx.stroke()
  }

  // Grab handles: a 2×2-checker square (surface + text) at each endpoint. The
  // square shape + checker tie them to the start/finish line and keep them
  // distinct from the round red cursor/track dots.
  for (const p of [a, b]) {
    const s = HANDLE_R // half-side
    ctx.fillStyle = light
    ctx.fillRect(p.x - s, p.y - s, s * 2, s * 2)
    ctx.fillStyle = dark
    ctx.fillRect(p.x - s, p.y - s, s, s) // top-left
    ctx.fillRect(p.x, p.y, s, s) // bottom-right
    ctx.lineWidth = 2
    ctx.strokeStyle = dark
    ctx.strokeRect(p.x - s, p.y - s, s * 2, s * 2)
  }
}

/** Sector gates: a short perpendicular segment + numbered marker at each
 *  gate's midpoint — deliberately smaller/thinner than the checkered
 *  start/finish band so the two never get confused. */
function drawSectorGates(
  ctx: CanvasRenderingContext2D,
  proj: MapProjection,
  gates: { line: LapLine; confirmed: boolean }[],
  hiddenIndex = -1,
): void {
  gates.forEach((g, i) => {
    if (i !== hiddenIndex) drawSectorGate(ctx, proj, g, i + 1)
  })
}

function drawSectorGate(
  ctx: CanvasRenderingContext2D,
  proj: MapProjection,
  g: { line: LapLine; confirmed: boolean },
  number: number,
): void {
  const a = proj.toPixel(g.line.a.lat, g.line.a.lon)
  const b = proj.toPixel(g.line.b.lat, g.line.b.lon)
  ctx.strokeStyle = GATE_COLOR
  ctx.lineWidth = g.confirmed ? 3 : 2
  ctx.setLineDash(g.confirmed ? [] : [5, 4])
  ctx.beginPath()
  ctx.moveTo(a.x, a.y)
  ctx.lineTo(b.x, b.y)
  ctx.stroke()
  ctx.setLineDash([])

    const mx = (a.x + b.x) / 2
    const my = (a.y + b.y) / 2
    ctx.fillStyle = cssVar('--color-surface')
    ctx.beginPath()
    ctx.arc(mx, my, 9, 0, Math.PI * 2)
    ctx.fill()
    ctx.lineWidth = 1.5
    ctx.strokeStyle = GATE_COLOR
    ctx.stroke()
    ctx.fillStyle = cssVar('--color-text')
    ctx.font = '10px sans-serif'
    ctx.textAlign = 'center'
    ctx.textBaseline = 'middle'
  ctx.fillText(String(number), mx, my)
}

/** A9 — unified extrema markers: numbered markers colour-graded green->red
 *  by valueFrac. MIN markers are filled circles (round, unlike the square
 *  gate/start-finish handles) — same visual as the old corner-apex markers.
 *  MAX markers are filled diamonds so the two kinds stay visually distinct
 *  at a glance when both are shown together on the same lap. Numbering is
 *  independent per kind (each starts at 1) so a "min #2" and "max #2" can
 *  coexist without implying an order between the two sets.
 *
 *  RaceChrono-style value label: the marker's own formatted value (e.g. an
 *  apex speed) drawn as small text just above it, so the number reads
 *  directly off the map instead of only via the side-panel list. Themed
 *  text colour (--color-text) with a stroked halo in the surface colour for
 *  contrast against any track/heatmap colour underneath — same halo
 *  technique used for the numbered marker glyph, just inverted (dark text +
 *  light halo instead of white text + no halo) since this label sits OUTSIDE
 *  the coloured marker, over the track/background rather than over the
 *  marker's own fill. */
function drawExtremaMarkers(
  ctx: CanvasRenderingContext2D,
  proj: MapProjection,
  markers: {
    lat: number
    lon: number
    value: number
    valueFrac: number
    kind: 'min' | 'max'
    label: string
  }[],
): void {
  let minSeen = 0
  let maxSeen = 0
  const MARK_R = 9
  const LABEL_OFFSET_Y = MARK_R + 11 // clears the marker glyph, sits just above it
  markers.forEach((m) => {
    const p = proj.toPixel(m.lat, m.lon)
    const numberLabel = m.kind === 'min' ? String(++minSeen) : String(++maxSeen)
    ctx.fillStyle = extremumColor(m.valueFrac)
    ctx.beginPath()
    if (m.kind === 'min') {
      ctx.arc(p.x, p.y, MARK_R, 0, Math.PI * 2)
    } else {
      // Diamond: same bounding radius as the circle so the two kinds read as
      // the same "size" of marker, just a different silhouette.
      ctx.moveTo(p.x, p.y - MARK_R)
      ctx.lineTo(p.x + MARK_R, p.y)
      ctx.lineTo(p.x, p.y + MARK_R)
      ctx.lineTo(p.x - MARK_R, p.y)
      ctx.closePath()
    }
    ctx.fill()
    ctx.lineWidth = 1.5
    ctx.strokeStyle = cssVar('--color-surface')
    ctx.stroke()
    ctx.fillStyle = '#fff'
    ctx.font = 'bold 10px sans-serif'
    ctx.textAlign = 'center'
    ctx.textBaseline = 'middle'
    ctx.fillText(numberLabel, p.x, p.y)

    // Value label, offset above the marker so it doesn't cover the glyph.
    const ly = p.y - LABEL_OFFSET_Y
    ctx.font = '11px sans-serif'
    ctx.textAlign = 'center'
    ctx.textBaseline = 'middle'
    ctx.lineWidth = 3
    ctx.strokeStyle = cssVar('--color-surface')
    ctx.lineJoin = 'round'
    ctx.strokeText(m.label, p.x, ly)
    ctx.fillStyle = cssVar('--color-text')
    ctx.fillText(m.label, p.x, ly)
  })
}

/** Cursor marker: a filled accent-colour dot at the current sample index —
 *  or, during playback, glided `cursorFrac` of the way toward the NEXT
 *  sample (see `interpolateSample`, ⑤/⑥) — or nothing when out of range /
 *  on a gap (no fix at that sample). */
function drawCursorMarker(
  ctx: CanvasRenderingContext2D,
  px: Float64Array,
  py: Float64Array,
  cursorIdx: number | null | undefined,
  cursorFrac: number,
  n: number,
): void {
  const p = interpolateSample(px, py, n, cursorIdx, cursorFrac)
  if (!p) return
  ctx.fillStyle = cssVar('--color-accent')
  ctx.beginPath()
  ctx.arc(p.x, p.y, 5, 0, Math.PI * 2)
  ctx.fill()
}

function draw(): void {
  const cv = canvas.value
  if (!cv) return
  const ctx = cv.getContext('2d')
  if (!ctx) return

  const { w, h } = setupCanvasFrame(cv, ctx)

  const track = props.track
  if (!track) {
    projection = null
    px = null
    py = null
    sampleIndex = null
    drawInteractionOverlay()
    return
  }

  // Multi-file overlay (賽道地圖多檔疊圖): fit the projection to the COMBINED
  // bounds of the active track + every overlaid session, not just the active
  // one — otherwise an overlay whose bbox extends past the active track's own
  // would draw (partly) off-canvas. See fitProjection's multi-track doc.
  const overlayTracks = props.overlayTracks ?? []
  const base = fitProjection(
    overlayTracks.length ? [track, ...overlayTracks.map((o) => o.track)] : track,
    w,
    h,
    PAD,
  )
  if (!base) {
    projection = null
    return
  }

  // Compose the base fit with the current zoom/pan into the view projection. The
  // composition is affine (uniform scale + translate of an affine fit), so every
  // downstream pixel calculation — polyline, line band, handles, lap offsets —
  // works unchanged in screen space, and lap-offset pixel shifts scale with zoom.
  lastW = w
  lastH = h
  const z = zoom.value
  const tx = panX.value
  const ty = panY.value
  const view = composeViewProjection(base, z, tx, ty)
  projection = view
  const proj = view

  drawTileBackground(ctx, base, z, tx, ty, w, h)
  drawImageBackground(ctx, w, h)

  // Project the active track (+ the focusRange sub-bbox for #7's auto-fit)
  // and every overlay track through the SAME base projection in one pass
  // each, then fold every bbox together so panning stays clamped to
  // whatever's actually drawn (multi-file overlay). Overlay pixels are
  // captured now but STROKED later (drawOverlayTracks, below) — right before
  // the active track's own polyline — so painter's-order keeps the active
  // session on top.
  const n = track.valid.length
  const activeProjected = projectSamples(track.lat, track.lon, track.valid, base.toPixel, z, tx, ty, props.focusRange)
  px = activeProjected.px
  py = activeProjected.py
  sampleIndex = buildTrackSampleSpatialIndex(px, py)
  let bbox: BBox | null = activeProjected.bbox

  const overlayPixels = overlayTracks.map((entry) => {
    const projected = projectSamples(entry.track.lat, entry.track.lon, entry.track.valid, base.toPixel, z, tx, ty)
    bbox = mergeBBox(bbox, projected.bbox)
    const { seamRows } = entry.track
    return { color: entry.color, xs: projected.px, ys: projected.py, offset: entry.offset, seamRows }
  })

  if (bbox) {
    baseMinX = bbox.minX
    baseMaxX = bbox.maxX
    baseMinY = bbox.minY
    baseMaxY = bbox.maxY
  }
  if (activeProjected.rangeBbox) {
    focusMinX = activeProjected.rangeBbox.minX
    focusMaxX = activeProjected.rangeBbox.maxX
    focusMinY = activeProjected.rangeBbox.minY
    focusMaxY = activeProjected.rangeBbox.maxY
  } else {
    focusMinX = NaN
    focusMaxX = NaN
    focusMinY = NaN
    focusMaxY = NaN
  }

  // Reference geo point + cos(lat) for converting a metres offset (#9 lap
  // alignment) to a constant pixel shift via the view projection.
  const ref = firstValidRefPoint(track.lat, track.lon, track.valid)
  const pixelShift = (off?: { x: number; y: number }): [number, number] =>
    metresOffsetToPixelShift(off, ref, ref.cosRefLat, proj.toPixel)

  // Heatmap swatches: bucketed by props.colorValues, at most HEAT_BUCKETS
  // strokes issued per stroked range regardless of sample count.
  const colorVals = props.colorValues
  const swatches = colorVals ? colormapSwatches(props.colormap ?? 'turbo', HEAT_BUCKETS) : []
  const heat = !!colorVals

  // ⑥ (second half) — geometric line smoothing amount (0..1, "忠實呈現" ->
  // "平順"; see settingsStore.trackLineSmoothing / this component's
  // `lineSmoothing` prop doc / trackSmoothing.ts's module doc). Sanitized
  // here (not trusted from the prop as-is) since it may come straight from a
  // persisted/imported setting.
  const smoothAmount = Number.isFinite(props.lineSmoothing) ? Math.max(0, Math.min(1, props.lineSmoothing as number)) : 0

  drawOverlayTracks(ctx, overlayPixels, pixelShift, smoothAmount)

  const highlightLaps = resolveHighlightSegments(props.highlightLaps, props.focusRange, cssVar('--color-accent'))
  const comparisonHighlights = props.comparisonLapHighlights ?? []
  const anySelection = highlightLaps.length > 0 || comparisonHighlights.length > 0

  // NOTE: keyed on `props.overlayTracks` directly (not the `overlayTracks`
  // local above, which falls back to a FRESH `[]` literal every call when
  // the prop is absent — that would defeat the cache for the common
  // single-file case, since `[] !== []` on every comparison).
  const activeSmoothed = smoothedActivePath(px, py, n, smoothAmount, track, props.overlayTracks, z, tx, ty, w, h)
  const contrast = backgroundTrackContrast(w, h)
  drawTrackPath(ctx, px, py, activeSmoothed.x, activeSmoothed.y, n, heat, anySelection, colorVals, swatches, contrast, track.seamRows)
  drawLapHighlights(ctx, highlightLaps, px, py, n, heat, colorVals, swatches, pixelShift, smoothAmount, track.seamRows)
  drawComparisonHighlights(ctx, comparisonHighlights, base, z, tx, ty, pixelShift, smoothAmount)
  if (dragging?.target.kind !== 'line') drawStartFinishLine(ctx, proj, props.line)
  const hiddenGateIndex = dragging?.target.kind === 'gate' ? dragging.target.index : -1
  drawSectorGates(ctx, proj, props.gates ?? [], hiddenGateIndex)
  drawExtremaMarkers(ctx, proj, props.extremaMarkers ?? [])
  drawInteractionOverlay()
}

// ── zoom / pan ──────────────────────────────────────────────────────────────

/**
 * Keep the track from being dragged entirely off-screen: each axis is clamped so
 * at least PAN_MARGIN px of the track's bbox stays inside the canvas. When the
 * track is smaller than the visible area the allowed range collapses, so we
 * centre it instead.
 */
const PAN_MARGIN = 48
function clampPan(): void {
  if (!lastW || !lastH || Number.isNaN(baseMinX)) return
  const z = zoom.value
  panX.value = clampPanAxis(panX.value, baseMinX, baseMaxX, lastW, z, PAN_MARGIN)
  panY.value = clampPanAxis(panY.value, baseMinY, baseMaxY, lastH, z, PAN_MARGIN)
}

/** Zoom by `factor` while keeping the geo point under screen (sx, sy) fixed. */
function zoomAbout(sx: number, sy: number, factor: number): void {
  const next = computeZoomAbout(sx, sy, factor, zoom.value, panX.value, panY.value, MIN_ZOOM, MAX_ZOOM)
  zoom.value = next.zoom
  panX.value = next.panX
  panY.value = next.panY
  clampPan()
}

function resetView(): void {
  // B117 stage 3 — a track swap mid-glide (the `watch(() => props.track, ...)`
  // below) must not let a stale glide keep writing panX/panY out from under
  // the reset it's about to perform.
  cancelPanMomentum()
  zoom.value = 1
  panX.value = 0
  panY.value = 0
  draw()
}

// Auto-fit margin around the focus segment's bbox, in CSS px (keeps the
// emphasized segment from touching the canvas edge).
const FOCUS_FIT_PAD = 48
// A focus bbox smaller than this fraction of the canvas (at zoom 1) isn't
// worth auto-fitting — it's already comfortably visible, so leave the user's
// current pan/zoom alone (conservative: emphasize always via the draw path
// above, auto-fit only for a real, zoomable-in sub-segment).
const FOCUS_FIT_MIN_FRACTION = 0.4

/**
 * Auto-fit the view (zoom/pan) to the focus segment's base-pixel bbox
 * (captured during the last draw() as focusMinX/Y..focusMaxX/Y), when that
 * bbox is a real sub-segment worth zooming into. Conservative by design —
 * see the task's "don't fight the user's manual pan/zoom" rule:
 *  - Only runs on a focusRange prop CHANGE (the watcher below), never on
 *    every draw/redraw, so panning/zooming the map manually while a focus is
 *    active is never overridden.
 *  - Skips entirely if the focus bbox already fills most of the canvas at
 *    zoom 1 (FOCUS_FIT_MIN_FRACTION) — a "sub-range" that's actually most of
 *    the visible track doesn't need zooming in further.
 *  - Skips if there's no valid bbox (no fixes in range) or no canvas size yet.
 */
function fitToFocus(): void {
  if (!lastW || !lastH || Number.isNaN(focusMinX) || Number.isNaN(baseMinX)) return
  const fit = computeFocusFit(
    { minX: focusMinX, maxX: focusMaxX, minY: focusMinY, maxY: focusMaxY },
    { minX: baseMinX, maxX: baseMaxX, minY: baseMinY, maxY: baseMaxY },
    lastW,
    lastH,
    FOCUS_FIT_PAD,
    FOCUS_FIT_MIN_FRACTION,
    MIN_ZOOM,
    MAX_ZOOM,
  )
  if (!fit) return
  zoom.value = fit.zoom
  panX.value = fit.panX
  panY.value = fit.panY
  clampPan()
}

function onWheel(e: WheelEvent): void {
  const pos = clientPos(e)
  if (!pos) return
  // Exponential so each notch is a constant ratio; deltaY < 0 (scroll up) zooms in.
  zoomAbout(pos.x, pos.y, Math.exp(-e.deltaY * 0.0015))
  draw()
}

// ── pointer handling ─────────────────────────────────────────────────────────

// Active pointers (by id) and the current interaction mode. 'idle' means hover
// (mouse, no button) → scrub the nearest sample; a press picks line / pan / pinch.
const pointers = new Map<number, { x: number; y: number }>()
type Mode = 'idle' | 'line' | 'pan' | 'pinch' | 'background'
let mode: Mode = 'idle'
// Which handle is being dragged in 'line' mode, and on what target: the
// start/finish line, or a gate (by index into props.gates). Reuses the exact
// same hit radius, pointer-capture and toGeo conversion as the start/finish
// line; only the emitted event and its target line differ.
type DragTarget = { kind: 'line' } | { kind: 'gate'; index: number }
type DragHandle = 'a' | 'b' | 'mid'
let dragging: { target: DragTarget; handle: DragHandle } | null = null
let dragStartGeo: { lat: number; lon: number } | null = null
let dragOriginLine: LapLine | null = null
// Drag geometry is deliberately local until pointer-up. Updating the Pinia
// owner on every pixel used to invalidate lap detection, validity bands and
// sector checks for the full recording during the gesture. The overlay canvas
// keeps the handle visually live while only the final geometry is committed.
let draftLine: LapLine | null = null
let draftGate: { index: number; line: LapLine } | null = null
let panLast: { x: number; y: number } | null = null
let pinchLast: { dist: number; cx: number; cy: number } | null = null

// ── B117 stage 3 — pan-release momentum ─────────────────────────────────────
// Rolling window of recent 'pan'-mode pointer positions (reused
// `pushSample`/`estimateVelocity2DPxPerSec` from sheetPhysics.ts — see this
// module's own top note), read once at release to estimate a 2D release
// velocity. Reset whenever a fresh single-pointer pan begins (both the
// direct pan-start in `onPointerDown` and the pinch->pan handoff in
// `onPointerUp`, mirroring how `panLast` itself is reset in both places).
let panSamples: PointerSample[] = []
let panMomentumId: number | null = null

/** Cancel any in-flight glide — called the instant a NEW pointer goes down
 *  (any mode, not just a future pan; see `onPointerDown`'s own call site) so
 *  a glide never fights a gesture that has already grabbed the map again. */
function cancelPanMomentum(): void {
  if (panMomentumId != null) {
    window.cancelAnimationFrame(panMomentumId)
    panMomentumId = null
  }
}

// Release velocities below this (px/s) read as "the finger just stopped",
// not a flick — skips the glide (and the one wasted rAF frame it would
// otherwise cost) entirely rather than animating an imperceptible creep.
const PAN_MOMENTUM_MIN_VELOCITY_PX_PER_SEC = 40
// Same decay constant `project()`/`momentumOffsetAt()` default to — kept as
// an explicit local so this glide's calibration is visible at the call site
// rather than an implicit default threaded through two function calls.
const PAN_MOMENTUM_DECAY = 0.998

/**
 * Start (or, given a below-threshold release velocity, decline to start) the
 * post-pan-release glide. Reuses `momentumOffsetAt` — an EXACT closed form,
 * not a per-frame numerically-integrated approximation (see that function's
 * own doc) — evaluated fresh from the FIXED release-time pan position and
 * release timestamp on every frame, rather than accumulating a running
 * per-frame delta: a dropped frame just means the next call lands on a later
 * point of the SAME curve, with no compounding drift.
 *
 * Routes through the SAME `clampPan()` the live drag already uses on every
 * frame (B117's own requirement: momentum can never escape the existing
 * bounds) — stage 4 will layer rubber-band resistance INTO that shared path
 * rather than this function needing its own separate boundary handling.
 */
function startPanMomentum(): void {
  const velocity = estimateVelocity2DPxPerSec(panSamples)
  panSamples = []
  if (prefersReducedMotion()) return
  if (Math.hypot(velocity.vx, velocity.vy) < PAN_MOMENTUM_MIN_VELOCITY_PX_PER_SEC) return

  const releasePanX = panX.value
  const releasePanY = panY.value
  const releaseTimeMs = performance.now()

  function step(): void {
    const elapsedMs = performance.now() - releaseTimeMs
    panX.value = releasePanX + momentumOffsetAt(velocity.vx, elapsedMs, PAN_MOMENTUM_DECAY)
    panY.value = releasePanY + momentumOffsetAt(velocity.vy, elapsedMs, PAN_MOMENTUM_DECAY)
    clampPan()
    draw()

    const remainingSpeed = Math.hypot(
      velocity.vx * PAN_MOMENTUM_DECAY ** elapsedMs,
      velocity.vy * PAN_MOMENTUM_DECAY ** elapsedMs,
    )
    if (remainingSpeed < PAN_MOMENTUM_MIN_VELOCITY_PX_PER_SEC) {
      panMomentumId = null
      return
    }
    panMomentumId = window.requestAnimationFrame(step)
  }
  panMomentumId = window.requestAnimationFrame(step)
}

function setupInteractionFrame(): CanvasRenderingContext2D | null {
  const cv = cursorCanvas.value
  if (!cv) return null
  const ctx = cv.getContext('2d')
  if (!ctx) return null
  const dpr = window.devicePixelRatio || 1
  const w = cv.clientWidth
  const h = cv.clientHeight
  const backingW = Math.round(w * dpr)
  const backingH = Math.round(h * dpr)
  if (cv.width !== backingW || cv.height !== backingH) {
    cv.width = backingW
    cv.height = backingH
  }
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
  ctx.clearRect(0, 0, w, h)
  return ctx
}

/** O(1) interaction layer: the shared cursor and an in-progress gate/line
 * preview never require the static track, tiles, heatmap or labels to redraw. */
function drawInteractionOverlay(): void {
  const ctx = setupInteractionFrame()
  if (!ctx || !projection) return
  if (draftLine) drawStartFinishLine(ctx, projection, draftLine)
  if (draftGate) drawSectorGate(ctx, projection, { line: draftGate.line, confirmed: true }, draftGate.index + 1)
  if (px && py) drawCursorMarker(ctx, px, py, props.cursorIdx, props.cursorFrac ?? 0, Math.min(px.length, py.length))
}

/** Position relative to the canvas, in CSS px, from any event with clientX/Y. */
function clientPos(e: { clientX: number; clientY: number }): { x: number; y: number } | null {
  if (!canvas.value) return null
  const rect = canvas.value.getBoundingClientRect()
  return { x: e.clientX - rect.left, y: e.clientY - rect.top }
}

function twoPointers(): [{ x: number; y: number }, { x: number; y: number }] | null {
  if (pointers.size < 2) return null
  const it = pointers.values()
  return [it.next().value!, it.next().value!]
}

/** Squared-distance hit test for a single line's two endpoints, shared below. */
function nearestHandle(
  line: LapLine,
  mx: number,
  my: number,
): { handle: 'a' | 'b'; distSq: number } | null {
  if (!projection) return null
  const a = projection.toPixel(line.a.lat, line.a.lon)
  const b = projection.toPixel(line.b.lat, line.b.lon)
  const da = (a.x - mx) ** 2 + (a.y - my) ** 2
  const db = (b.x - mx) ** 2 + (b.y - my) ** 2
  const hit = HANDLE_HIT * HANDLE_HIT
  if (da > hit && db > hit) return null
  return da <= db ? { handle: 'a', distSq: da } : { handle: 'b', distSq: db }
}

function gateHandle(line: LapLine, mx: number, my: number): { handle: DragHandle; distSq: number } | null {
  const endpoint = nearestHandle(line, mx, my)
  if (!projection) return endpoint
  const a = projection.toPixel(line.a.lat, line.a.lon)
  const b = projection.toPixel(line.b.lat, line.b.lon)
  const midX = (a.x + b.x) / 2
  const midY = (a.y + b.y) / 2
  const distSq = (midX - mx) ** 2 + (midY - my) ** 2
  if (distSq > HANDLE_HIT * HANDLE_HIT) return endpoint
  return !endpoint || distSq < endpoint.distSq ? { handle: 'mid', distSq } : endpoint
}

/**
 * Which handle (if any) is under the pointer, within the hit radius — checked
 * across the start/finish line AND every gate. When several targets' handles
 * overlap, the closest one wins.
 */
function handleAt(mx: number, my: number): { target: DragTarget; handle: DragHandle } | null {
  if (!projection) return null
  let best: { target: DragTarget; handle: DragHandle; distSq: number } | null = null

  if (props.line) {
    const hit = nearestHandle(props.line, mx, my)
    if (hit) best = { target: { kind: 'line' }, handle: hit.handle, distSq: hit.distSq }
  }

  const gates = props.gates ?? []
  gates.forEach((g, index) => {
    const hit = gateHandle(g.line, mx, my)
    if (hit && (!best || hit.distSq < best.distSq)) {
      best = { target: { kind: 'gate', index }, handle: hit.handle, distSq: hit.distSq }
    }
  })

  return best ? { target: best.target, handle: best.handle } : null
}

function onPointerDown(e: PointerEvent): void {
  cancelPendingHover()
  // B36 — the map now bleeds to the true viewport edge on mobile (see
  // `.track-wrap.fill`'s `--card-bleed-x` styling below), so a touch drag
  // STARTING right at that edge would fight the OS/browser's own edge-swipe
  // "go back" gesture (this canvas sets `touch-action: none`, i.e. it
  // otherwise claims every touch gesture for itself). Only touch is gated
  // (mouse/pen have no such OS gesture to protect, and only matters when a
  // coarse pointer is actually present — see edgeGesture.ts's own doc) —
  // bail out WITHOUT capturing/preventing so the platform's own gesture
  // recognizer still gets first look at the touch.
  if (e.pointerType === 'touch' && anyPointerCoarse.value && isEdgeGestureZone(e.clientX, window.innerWidth)) {
    return
  }
  const pos = clientPos(e)
  if (!pos) return
  pointers.set(e.pointerId, pos)
  canvas.value?.setPointerCapture(e.pointerId)
  // B117 stage 3 — any pointer this component actually starts handling
  // (pinch/line-drag/background-drag/pan alike) cancels an in-flight glide
  // immediately: "cancel the glide the instant a new pointer goes down" is
  // non-negotiable regardless of which gesture the new pointer turns out to
  // start.
  cancelPanMomentum()

  if (pointers.size >= 2) {
    // Second finger down → pinch zoom/pan; abandon any line/pan in progress.
    mode = 'pinch'
    dragging = null
    draftLine = null
    draftGate = null
    const [p1, p2] = twoPointers()!
    pinchLast = { dist: Math.hypot(p2.x - p1.x, p2.y - p1.y), cx: (p1.x + p2.x) / 2, cy: (p1.y + p2.y) / 2 }
    draw()
    e.preventDefault()
    return
  }

  // Single pointer: grab a start/finish or confirmed-gate handle if one is
  // under it, else pan.
  if (alignBackground.value && background.settings.value.kind === 'image') {
    mode = 'background'
    panLast = pos
    e.preventDefault()
    return
  }
  const h = handleAt(pos.x, pos.y)
  if (h) {
    mode = 'line'
    dragging = h
    dragStartGeo = projection?.toGeo(pos.x, pos.y) ?? null
    if (h.target.kind === 'line' && props.line) {
      draftLine = { a: { ...props.line.a }, b: { ...props.line.b } }
      dragOriginLine = { a: { ...props.line.a }, b: { ...props.line.b } }
    } else if (h.target.kind === 'gate') {
      const gate = (props.gates ?? [])[h.target.index]
      draftGate = gate
        ? { index: h.target.index, line: { a: { ...gate.line.a }, b: { ...gate.line.b } } }
        : null
      dragOriginLine = gate ? { a: { ...gate.line.a }, b: { ...gate.line.b } } : null
    }
    // Remove the dragged target from the static layer once; subsequent moves
    // repaint only the tiny interaction overlay.
    draw()
  } else {
    mode = 'pan'
    panLast = pos
    panSamples = [{ t: performance.now(), x: pos.x, y: pos.y }]
  }
  e.preventDefault()
}

function onPointerMove(e: PointerEvent): void {
  if (pointers.has(e.pointerId)) {
    const pos = clientPos(e)
    if (pos) pointers.set(e.pointerId, pos)
  }

  if (mode === 'pinch') {
    const two = twoPointers()
    if (!two || !pinchLast) return
    const [p1, p2] = two
    const dist = Math.hypot(p2.x - p1.x, p2.y - p1.y)
    const cx = (p1.x + p2.x) / 2
    const cy = (p1.y + p2.y) / 2
    if (dist > 0 && pinchLast.dist > 0) zoomAbout(cx, cy, dist / pinchLast.dist)
    // Also translate by the midpoint movement so a two-finger drag pans.
    panX.value += cx - pinchLast.cx
    panY.value += cy - pinchLast.cy
    clampPan()
    pinchLast = { dist, cx, cy }
    draw()
    return
  }

  if (mode === 'line' && dragging && projection) {
    const pos = clientPos(e)
    if (!pos) return
    const geo = projection.toGeo(pos.x, pos.y)
    const { target, handle } = dragging
    if (target.kind === 'line') {
      if (!draftLine) return
      const next: LapLine = { a: { ...draftLine.a }, b: { ...draftLine.b } }
      if (handle !== 'mid') next[handle] = { lat: geo.lat, lon: geo.lon }
      draftLine = next
    } else {
      if (!draftGate || draftGate.index !== target.index) return
      const next: LapLine = { a: { ...draftGate.line.a }, b: { ...draftGate.line.b } }
      if (handle === 'mid' && dragStartGeo && dragOriginLine) {
        const dLat = geo.lat - dragStartGeo.lat
        const dLon = geo.lon - dragStartGeo.lon
        next.a = { lat: dragOriginLine.a.lat + dLat, lon: dragOriginLine.a.lon + dLon }
        next.b = { lat: dragOriginLine.b.lat + dLat, lon: dragOriginLine.b.lon + dLon }
      } else if (handle !== 'mid') {
        next[handle] = { lat: geo.lat, lon: geo.lon }
      }
      draftGate = { index: target.index, line: next }
    }
    drawInteractionOverlay()
    return
  }

  if (mode === 'pan') {
    const pos = clientPos(e)
    if (!pos || !panLast) return
    panX.value += pos.x - panLast.x
    panY.value += pos.y - panLast.y
    panLast = pos
    panSamples = pushSample(panSamples, { t: performance.now(), x: pos.x, y: pos.y })
    clampPan()
    draw()
    return
  }

  if (mode === 'background') {
    const pos = clientPos(e)
    if (!pos || !panLast) return
    background.nudgeImage(pos.x - panLast.x, pos.y - panLast.y)
    panLast = pos
    draw()
    return
  }

  // Idle hover (mouse, no button): scrub the nearest sample for chart sync.
  // Only selects when the pointer is actually near the track line (HIT radius),
  // so the whitespace around it doesn't snap to the outermost point.
  if (!sampleIndex) return
  const pos = clientPos(e)
  if (!pos) return
  // B30b(a) — prefer snapping onto a currently highlighted/selected SAME-FILE
  // lap's own samples (see nearestSample's doc for why: overlapping laps on a
  // closed-loop track can otherwise steal the nearest-point hit and silently
  // break the overlay chart's cursor mapping, which only follows a sample
  // that's actually inside a selected lap). `highlightLaps` indexes into
  // THIS track's own samples (unlike `comparisonLapHighlights`, which indexes
  // into other sessions' tracks — never valid ranges here).
  scheduleHover(pos)
}

let pendingHover: { x: number; y: number } | null = null
let hoverFrame: number | null = null
function cancelPendingHover(): void {
  pendingHover = null
  if (hoverFrame != null) cancelAnimationFrame(hoverFrame)
  hoverFrame = null
}
function scheduleHover(pos: { x: number; y: number }): void {
  pendingHover = pos
  if (hoverFrame != null) return
  hoverFrame = requestAnimationFrame(() => {
    hoverFrame = null
    const current = pendingHover
    pendingHover = null
    const index = sampleIndex
    if (!current || !index) return
    const preferredRanges = (props.highlightLaps ?? []).map((lap) => ({
      startIdx: lap.startIdx,
      endIdx: lap.endIdx,
    }))
    emit(
      'cursor',
      nearestIndexedSample(
        index,
        current.x,
        current.y,
        resolveTrackHitRadius(anyPointerCoarse.value),
        preferredRanges,
      ),
    )
  })
}

function onPointerUp(e: PointerEvent): void {
  pointers.delete(e.pointerId)
  canvas.value?.releasePointerCapture(e.pointerId)

  if (mode === 'pinch') {
    // Lifting one finger of a pinch → continue panning with the one that remains.
    if (pointers.size === 1) {
      mode = 'pan'
      panLast = pointers.values().next().value ?? null
      pinchLast = null
      // B117 stage 3 — fresh velocity window for the single-finger
      // continuation, same reasoning as the plain pan-start above: a
      // release estimate should reflect the CONTINUATION's own motion, not
      // get diluted by the two-finger pinch's midpoint motion beforehand.
      panSamples = panLast ? [{ t: performance.now(), x: panLast.x, y: panLast.y }] : []
    } else if (pointers.size === 0) {
      mode = 'idle'
      pinchLast = null
    }
    return
  }

  // B117 stage 3 — capture BEFORE `mode` is reset to 'idle' below (the
  // `pointers.size === 0` branch unconditionally resets it regardless of
  // what gesture was actually live — see that branch's own pre-existing
  // handling of 'line'/'background' releases).
  const wasPanning = mode === 'pan'

  if (pointers.size === 0) {
    if (dragging?.target.kind === 'line' && draftLine) emit('update:line', draftLine)
    if (dragging?.target.kind === 'gate' && draftGate) emit('update:gate', draftGate.index, draftGate.line)
    mode = 'idle'
    dragging = null
    dragStartGeo = null
    dragOriginLine = null
    panLast = null
    if (wasPanning) startPanMomentum()
    drawInteractionOverlay()
  }
}

function onPointerLeave(): void {
  // Clear the scrub cursor only when not mid-gesture (capture keeps gestures alive).
  if (mode === 'idle') {
    cancelPendingHover()
    emit('cursor', null)
  }
}

// Cursor changes are coalesced to one cheap overlay paint per display frame.
// Static map work is intentionally absent from this path.
let cursorDrawScheduled = false
function scheduleDraw(): void {
  if (cursorDrawScheduled) return
  cursorDrawScheduled = true
  requestAnimationFrame(() => {
    cursorDrawScheduled = false
    drawInteractionOverlay()
  })
}

onMounted(() => {
  draw()
  ro = new ResizeObserver(() => draw())
  if (canvas.value) ro.observe(canvas.value)
  // dpr / viewport changes (devtools device-mode toggle) may not trigger RO.
  window.addEventListener('resize', draw)
  window.addEventListener('keydown', onMaximizedKeydown)
  themeObserver = new MutationObserver(() => {
    contrastCache = null
    draw()
  })
  themeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] })
})
onBeforeUnmount(() => {
  ro?.disconnect()
  themeObserver?.disconnect()
  window.removeEventListener('resize', draw)
  window.removeEventListener('keydown', onMaximizedKeydown)
  // B54 — a pending settle-debounced tile fetch must not fire (and call
  // draw() on a torn-down canvas) after this component is gone.
  if (tileSettleTimer !== null) {
    clearTimeout(tileSettleTimer)
    tileSettleTimer = null
  }
  cancelPendingHover()
  cancelPanMomentum()
})

// A new track has a different fit, so any prior zoom/pan no longer makes sense.
watch(() => props.track, () => resetView())
watch(() => props.cursorIdx, () => scheduleDraw())
// ⑤/⑥ playback: a frac-only change (marker gliding between two samples,
// cursorIdx unchanged) must redraw too — same coalesced rAF path, so a
// playback frame still costs exactly one overlay paint.
watch(() => props.cursorFrac, () => scheduleDraw())
watch(() => props.line, () => {
  if (dragging?.target.kind !== 'line') draftLine = null
  draw()
})
watch(() => props.highlightLaps, () => draw())
watch(() => props.comparisonLapHighlights, () => draw())
// #7: on a focusRange CHANGE (not every draw — see fitToFocus's docs), draw
// once to (re)capture this range's base-pixel bbox, auto-fit the view to it
// when it's a real sub-segment, then draw again to render at the new
// zoom/pan. Emphasis rendering itself happens unconditionally inside draw()
// (already covered by this watch firing draw() at least once).
watch(
  () => props.focusRange,
  (r) => {
    draw()
    if (r) fitToFocus()
    draw()
  },
)
watch(() => props.colorValues, () => draw())
watch(() => props.colormap, () => draw())
watch(() => props.gates, () => {
  if (dragging?.target.kind !== 'gate') draftGate = null
  draw()
})
watch(() => props.extremaMarkers, () => draw())
// Multi-file overlay: toggling a session on/off changes what's drawn AND the
// combined fit (fitProjection bounds), so just redraw — the user's zoom/pan
// is deliberately left alone (unlike a track IDENTITY change above, an
// overlay toggle is an additive comparison act, not a context switch; the
// re-fit only matters at zoom 1, and clampPan keeps any current pan legal
// against the new bbox on the next gesture).
watch(() => props.overlayTracks, () => draw())
watch(background.settings, () => draw(), { deep: true })
watch(background.image, () => draw())
</script>

<template>
  <!-- In-card maximize (B7): no Teleport — the map stays exactly where it is
       in the grid/card DOM. `maximized` only adds a class hook (for any
       future styling) and is emitted to the host, which hides its OTHER body
       content so `.fill`'s existing flex-grow expands the map to fill the
       card (see the `maximized` ref's module doc above). -->
  <div class="track-wrap" :class="{ fill: fillHeight, maximized }">
    <canvas
      ref="canvas"
      class="track"
      :class="{ fill: fillHeight, maximized }"
      v-tooltip="t('analyzer.zoomHint')"
      @pointerdown="onPointerDown"
      @pointermove="onPointerMove"
      @pointerup="onPointerUp"
      @pointercancel="onPointerUp"
      @pointerleave="onPointerLeave"
      @wheel.prevent="onWheel"
      @dblclick="resetView"
    />
    <canvas ref="cursorCanvas" class="track-interaction" aria-hidden="true" />
    <MapBackgroundControls
      class="background-control"
      :settings="background.settings.value"
      :has-image="Boolean(background.image)"
      :upload-failed="background.uploadFailed.value"
      @upload="async (file) => await background.upload(file)"
      @kind="background.setKind"
      @satellite-key="background.setSatelliteKey"
      @nudge="background.nudgeImage"
      @scale="background.scaleImage"
      @reset="background.resetImageAlignment"
    />
    <label v-if="background.settings.value.kind === 'image' && background.image.value" class="align-background">
      <input v-model="alignBackground" type="checkbox" /> {{ t('analyzer.mapBackground.dragAlign') }}
    </label>
    <a v-if="background.settings.value.kind === 'osm'" class="osm-attribution" href="https://www.openstreetmap.org/copyright" target="_blank" rel="noreferrer">© OpenStreetMap contributors</a>
    <!-- ⑤ follow-up — top-right overlay row: "reset view" (conditional) and
         the host's own overlay-top-right slot content (MapCard's ▶/⏸ button)
         share ONE flex row instead of both claiming the same absolute corner,
         so they can never overlap regardless of whether `showReset` is
         active. Order is reset-view FIRST, slot LAST: the row itself is
         anchored by `right: 8px` on the CONTAINER, so the last (rightmost)
         child is the one that stays pinned exactly in the corner — keeping
         the play button's position fixed whether or not reset-view is
         present, while reset-view slides in to its left only when the user
         has actually zoomed/panned. `pointer-events: none` on the row (with
         `auto` restored on its children) keeps the rest of this corner free
         for the map's own pan/zoom gestures — only the buttons themselves
         capture pointer input. -->
    <div class="map-controls-tr">
      <button v-if="showReset" type="button" class="reset-view" @click="resetView">
        {{ t('analyzer.resetView') }}
      </button>
      <slot name="overlay-top-right" />
    </div>
    <button
      v-if="!maximized"
      type="button"
      class="maximize-toggle"
      :aria-label="t('analyzer.maximizeMap')"
      v-tooltip="t('analyzer.maximizeMap')"
      @click="toggleMaximize"
    >
      <svg class="maximize-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <path d="M8 3H3v5M16 3h5v5M8 21H3v-5M16 21h5v-5" />
      </svg>
    </button>
    <button
      v-else
      type="button"
      class="maximize-toggle maximize-toggle--close"
      :aria-label="t('analyzer.minimizeMap')"
      v-tooltip="t('analyzer.minimizeMap')"
      @click="toggleMaximize"
    >
      <svg class="maximize-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true">
        <path d="M6 6l12 12M18 6L6 18" />
      </svg>
    </button>
  </div>
</template>

<style scoped>
.track-wrap {
  position: relative;
}
/* #8/T1 — inside a dashboard grid item's card body (a flex COLUMN — see
   DashboardCard's `.body`): take the REMAINING space after the card's text
   rows (legend/hints/lap-band inputs) instead of the old `height: 100%`,
   which claimed the whole body and pushed every text row out of view. The
   min-height keeps the map usable when the card is small — beyond that the
   body scrolls rather than squashing the canvas to nothing. */
.track-wrap.fill {
  display: flex;
  /* Basis 0, not auto — the canvas inside sizes itself from THIS wrapper's
     laid-out height (draw() reads clientHeight), so a content-based basis
     would be circular. Basis 0 + grow 1 = "whatever the text rows leave". */
  flex: 1 1 0;
  min-height: 120px;
  /* B36 — 手機單欄模式地圖出血貼邊: same `--card-bleed-x` mechanism as
     UPlotChart.vue's `.uplot-wrap.fill` (see its own, more detailed doc) —
     0 everywhere except inside a non-pinned DashboardCard on mobile, so this
     is a total no-op wherever the map is used outside the dashboard grid.
     `.track`'s own 1px border still shows right at the true edge once
     bled — a deliberate "framed edge-to-edge" look, not something this
     removes. */
  margin-left: calc(-1 * var(--card-bleed-x, 0px));
  margin-right: calc(-1 * var(--card-bleed-x, 0px));
  width: calc(100% + 2 * var(--card-bleed-x, 0px));
}
.track {
  display: block;
  width: 100%;
  height: 320px;
  background: var(--color-bg);
  border: 1px solid var(--color-border);
  border-radius: var(--radius);
  /* the map owns wheel/drag/pinch gestures (zoom & pan), like an embedded map */
  touch-action: none;
}
.track.fill {
  height: 100%;
  flex: 1 1 auto;
  min-height: 0;
}
.track-interaction {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  pointer-events: none;
  border-radius: var(--radius);
}
.background-control { position: absolute; left: 8px; bottom: 8px; max-width: min(300px, calc(100% - 16px)); background: var(--color-surface); border: 1px solid var(--color-border); border-radius: var(--radius); padding: 3px 6px; }
.align-background { position: absolute; left: 8px; top: 48px; background: var(--color-surface); padding: 6px; border-radius: var(--radius); font-size: var(--text-md); }
.osm-attribution { position: absolute; right: 8px; bottom: 4px; color: var(--color-text-muted); background: var(--color-surface); font-size: var(--text-2xs); }
:root[data-any-pointer-coarse] .align-background { min-height: 44px; display: flex; align-items: center; }
/* ⑤ follow-up — shared top-right overlay row (reset-view + host slot, e.g.
   MapCard's play/pause button). `pointer-events: none` on the row itself so
   the empty space around the button(s) still falls through to the map's own
   pan/zoom gestures; `auto` is restored on the row's own children so only the
   buttons capture pointer input. */
.map-controls-tr {
  position: absolute;
  top: 8px;
  right: 8px;
  display: flex;
  align-items: center;
  gap: 6px;
  pointer-events: none;
}
.map-controls-tr > * {
  pointer-events: auto;
}
.reset-view {
  /* height parity with the 32px icon buttons it now sits beside (maximize-
     toggle / MapCard's play-toggle) — this is a TEXT button so we grow it
     with min-height + flex-centering rather than a hard height, keeping the
     label vertically centred while the box still sizes to its text/padding
     horizontally. */
  display: inline-flex;
  align-items: center;
  min-height: 32px;
  padding: 4px 10px;
  font-size: var(--text-md);
  background: var(--color-surface);
  color: var(--color-text);
  border: 1px solid var(--color-border);
  border-radius: var(--radius);
  cursor: pointer;
}
.reset-view:hover {
  border-color: var(--color-text-muted);
}
/* §8 touch-target convention: grow the hit target to >=44px on coarse
   pointers by writing the :root[...] attribute selector directly (never
   wrapped in the Vue scoped-CSS global-selector escape hatch) — see
   test/lint/scopedCssGlobalBan.test.ts. Only min-height, not min-width:
   .reset-view is a text button and should keep sizing to its label
   horizontally, matching the desktop min-height-only treatment above. */
:root[data-any-pointer-coarse] .reset-view {
  min-height: 44px;
}

/* B7 — in-card maximize: `.maximized` on `.track-wrap`/`.track` is kept as a
   styling hook (and a stable test/DOM signal of the toggle's state) even
   though no rule currently keys off it — the actual "fill the card" effect
   comes entirely from the host hiding its other body content, which lets
   `.track-wrap.fill`'s existing flex-grow (above) expand into the reclaimed
   space. No fixed/viewport-covering positioning here (unlike the old mobile-
   only fullscreen overlay this replaces): the map never leaves its card. */
.maximize-toggle {
  position: absolute;
  top: 8px;
  left: 8px;
  display: flex;
  align-items: center;
  justify-content: center;
  width: 32px;
  height: 32px;
  padding: 0;
  font-size: var(--text-xl);
  line-height: 1;
  background: var(--color-surface);
  color: var(--color-text);
  border: 1px solid var(--color-border);
  border-radius: var(--radius);
  cursor: pointer;
}
.maximize-toggle:hover {
  border-color: var(--color-text-muted);
}
/* §8 touch-target convention, mirroring MapCard's .play-toggle coarse rule
   (same min-width/min-height 44px shape, since both are fixed-size icon
   buttons) — see test/lint/scopedCssGlobalBan.test.ts. Applies to both the
   open (`.maximize-toggle`) and maximized-close (`.maximize-toggle--close`)
   variants since the latter always carries the base class too. */
:root[data-any-pointer-coarse] .maximize-toggle {
  min-width: 44px;
  min-height: 44px;
}
.maximize-icon {
  display: block;
  width: 18px;
  height: 18px;
  flex: none;
}
</style>
