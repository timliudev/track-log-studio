// @vitest-environment happy-dom
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { mount, type VueWrapper } from '@vue/test-utils'
import { createI18n } from 'vue-i18n'
import { createPinia, setActivePinia } from 'pinia'
import TrackMap from '@/features/analyzer/TrackMap.vue'
import { vTooltip } from '@/directives/tooltip'
import zhHant from '@/i18n/locales/zh-Hant'
import en from '@/i18n/locales/en'
import { fitProjection } from '@/features/analyzer/projection'
import { colormapSwatches } from '@/domain/analysis/colormap'
import type { GpsTrack } from '@/domain/analysis/gpsTrack'
import type { LapLine } from '@/domain/analysis/laps'

/**
 * Refactor-protection tests for TrackMap.vue's draw() (M3): draw() is a large
 * canvas-drawing function about to be split into small named steps + pure
 * geometry helpers. The existing TrackMap tests (cursorRedraw/maximize) only
 * assert on call COUNTS or DOM/emit side effects, never on the actual drawn
 * geometry — so they wouldn't catch a refactor that subtly reorders or
 * mis-projects what gets drawn. These tests pin down the exact canvas call
 * sequence (coordinates, styles, counts) for representative prop
 * combinations BEFORE the refactor, using a recording 2D context stub, so
 * the same assertions can be re-run unchanged afterward to prove behavior
 * didn't move.
 */

let wrapper: VueWrapper | null = null

/** A simple 5-point track with a constant lat/lon step, no gaps. */
function makeTrack(n = 5): GpsTrack {
  const lat = new Float64Array(n)
  const lon = new Float64Array(n)
  const valid = new Uint8Array(n)
  for (let i = 0; i < n; i++) {
    lat[i] = 35 + i * 0.001
    lon[i] = 135 + i * 0.001
    valid[i] = 1
  }
  return { lat, lon, valid }
}

interface Call {
  method: string
  args: unknown[]
}

/** Rounds numbers so float noise doesn't make assertions brittle. */
function round(v: unknown): unknown {
  return typeof v === 'number' ? Math.round(v * 1000) / 1000 : v
}

function recordingContext(calls: Call[]) {
  const proxy: Record<string, unknown> = {
    setTransform: vi.fn(),
    clearRect: vi.fn(),
    closePath: vi.fn(),
    save: vi.fn(),
    restore: vi.fn(),
    setLineDash: vi.fn(),
  }
  const tracked = [
    'beginPath',
    'moveTo',
    'lineTo',
    'stroke',
    'fill',
    'arc',
    'fillRect',
    'strokeRect',
    'fillText',
    'strokeText',
  ]
  for (const m of tracked) {
    proxy[m] = (...args: unknown[]) => {
      calls.push({ method: m, args: args.map(round) })
    }
  }
  // Style/property setters recorded as pseudo-calls so ordering relative to
  // draw calls is preserved.
  let _strokeStyle = ''
  let _fillStyle = ''
  let _lineWidth = 0
  let _font = ''
  let _textAlign = ''
  let _textBaseline = ''
  let _lineJoin = ''
  Object.defineProperties(proxy, {
    strokeStyle: {
      get: () => _strokeStyle,
      set: (v: string) => {
        _strokeStyle = v
        calls.push({ method: 'set:strokeStyle', args: [v] })
      },
    },
    fillStyle: {
      get: () => _fillStyle,
      set: (v: string) => {
        _fillStyle = v
        calls.push({ method: 'set:fillStyle', args: [v] })
      },
    },
    lineWidth: {
      get: () => _lineWidth,
      set: (v: number) => {
        _lineWidth = v
        calls.push({ method: 'set:lineWidth', args: [v] })
      },
    },
    font: { get: () => _font, set: (v: string) => (_font = v) },
    textAlign: { get: () => _textAlign, set: (v: string) => (_textAlign = v) },
    textBaseline: { get: () => _textBaseline, set: (v: string) => (_textBaseline = v) },
    lineJoin: { get: () => _lineJoin, set: (v: string) => (_lineJoin = v) },
  })
  return proxy
}

function mountMap(props: Record<string, unknown>) {
  const i18n = createI18n({
    legacy: false,
    locale: 'zh-Hant',
    fallbackLocale: 'en',
    messages: { 'zh-Hant': zhHant, en },
  })
  wrapper = mount(TrackMap, {
    props: { track: null, cursorIdx: null, line: null, ...props },
    global: { plugins: [i18n], directives: { tooltip: vTooltip } },
  })
  return wrapper
}

/** Mounts, wires the recording context + fixed canvas size, forces one draw. */
async function drawWith(props: Record<string, unknown>, w = 400, h = 300): Promise<Call[]> {
  const calls: Call[] = []
  const w0 = mountMap(props)
  const canvas = w0.find('canvas.track').element as HTMLCanvasElement
  const overlay = w0.find('canvas.track-interaction').element as HTMLCanvasElement
  const ctx = recordingContext(calls)
  // @ts-expect-error test stub — happy-dom's canvas has no real 2D context
  canvas.getContext = () => ctx
  // @ts-expect-error test stub — interaction canvas records into the same call log
  overlay.getContext = () => ctx
  Object.defineProperty(canvas, 'clientWidth', { value: w, configurable: true })
  Object.defineProperty(canvas, 'clientHeight', { value: h, configurable: true })
  Object.defineProperty(overlay, 'clientWidth', { value: w, configurable: true })
  Object.defineProperty(overlay, 'clientHeight', { value: h, configurable: true })
  // Any prop change re-triggers draw() with the mocked context/size now wired up.
  await w0.setProps({ track: props.track ? { ...(props.track as GpsTrack) } : null })
  return calls
}

/** B30b — TrackMap now reads `useInputCapabilities()` (for the map-hover hit
 *  radius), which pulls in `useSettingsStore()` (a persisted-to-localStorage
 *  Pinia store); happy-dom doesn't provide a working `localStorage` unless
 *  something stubs it in, so every mount needs both an active Pinia AND this
 *  stub — same pattern used by GearPanel's tests. */
function installMemoryLocalStorage(): void {
  let store = new Map<string, string>()
  vi.stubGlobal('localStorage', {
    getItem: (k: string) => (store.has(k) ? store.get(k)! : null),
    setItem: (k: string, v: string) => {
      store.set(k, v)
    },
    removeItem: (k: string) => {
      store.delete(k)
    },
    clear: () => {
      store = new Map<string, string>()
    },
  })
}

beforeEach(() => {
  installMemoryLocalStorage()
  setActivePinia(createPinia())
})

afterEach(() => {
  wrapper?.unmount()
  wrapper = null
})

describe('TrackMap draw() refactor protection (M3 baseline)', () => {
  it('plain track uses an opposite-colour casing plus contrast centre at the exact coordinates', async () => {
    const track = makeTrack(5)
    const calls = await drawWith({ track })

    const base = fitProjection(track, 400, 300, 16)!
    const expectedPts = Array.from({ length: 5 }, (_, i) => base.toPixel(track.lat[i], track.lon[i]))

    // No line/gates/extrema/cursor/heatmap → no arc/fillRect/strokeRect/fillText/strokeText at all.
    expect(calls.filter((c) => c.method === 'arc')).toHaveLength(0)
    expect(calls.filter((c) => c.method === 'fillRect')).toHaveLength(0)
    expect(calls.filter((c) => c.method === 'strokeRect')).toHaveLength(0)
    expect(calls.filter((c) => c.method === 'fillText')).toHaveLength(0)
    expect(calls.filter((c) => c.method === 'strokeText')).toHaveLength(0)

    // Same geometry is painted twice: wide casing first, narrow centre last.
    expect(calls.filter((c) => c.method === 'beginPath')).toHaveLength(2)
    expect(calls.filter((c) => c.method === 'stroke')).toHaveLength(2)
    const moveTo = calls.filter((c) => c.method === 'moveTo')
    const lineTo = calls.filter((c) => c.method === 'lineTo')
    expect(moveTo).toHaveLength(2)
    expect(lineTo).toHaveLength(8)
    expect(moveTo[0].args).toEqual([round(expectedPts[0].x), round(expectedPts[0].y)])
    expect(moveTo[1].args).toEqual(moveTo[0].args)
    for (let pass = 0; pass < 2; pass++) {
      for (let i = 1; i < 5; i++) {
        expect(lineTo[pass * 4 + i - 1].args).toEqual([round(expectedPts[i].x), round(expectedPts[i].y)])
      }
    }

    const widths = calls.filter((c) => c.method === 'set:lineWidth').map((c) => c.args[0])
    const colors = calls.filter((c) => c.method === 'set:strokeStyle').map((c) => c.args[0])
    expect(widths).toEqual([5, 2.5])
    expect(colors).toEqual(['#111111', '#ffffff'])
  })

  it('heatmap (colorValues set, no selection): buckets segments and strokes only non-empty buckets with the matching colormap swatch, in bucket order', async () => {
    const track = makeTrack(5)
    // Values chosen so consecutive-pair averages land in distinct, known buckets.
    const colorValues = new Float64Array([0, 0.25, 0.5, 0.75, 1])
    const calls = await drawWith({ track, colorValues, colormap: 'turbo' })

    const HEAT_BUCKETS = 32
    const swatches = colormapSwatches('turbo', HEAT_BUCKETS)
    // Reference bucket assignment, replicating draw()'s own formula independent
    // of its implementation (segment [i, i+1] buckets by the AVERAGE of the two
    // endpoint values).
    const buckets: number[][] = Array.from({ length: HEAT_BUCKETS }, () => [])
    for (let i = 0; i < 4; i++) {
      const avg = (colorValues[i] + colorValues[i + 1]) / 2
      const b = Math.min(HEAT_BUCKETS - 1, Math.max(0, Math.round(avg * (HEAT_BUCKETS - 1))))
      buckets[b].push(i)
    }
    const nonEmpty = buckets.map((seg, b) => ({ b, seg })).filter((x) => x.seg.length > 0)

    // No plain-track fallback stroke: exactly one stroke() per non-empty bucket.
    expect(calls.filter((c) => c.method === 'stroke')).toHaveLength(nonEmpty.length)

    const strokeStyleSets = calls.filter((c) => c.method === 'set:strokeStyle')
    // Every strokeStyle used during the heatmap pass is a real swatch color,
    // and they appear in ascending bucket order (buckets iterated 0..31, only
    // non-empty ones draw).
    const heatmapColors = strokeStyleSets.slice(-nonEmpty.length).map((c) => c.args[0])
    expect(heatmapColors).toEqual(nonEmpty.map((x) => swatches[x.b]))

    expect(calls.filter((c) => c.method === 'set:lineWidth').some((c) => c.args[0] === 2.5)).toBe(true)
  })

  it('does not apply contrast casing to selected-lap identity colours', async () => {
    const track = makeTrack(5)
    const calls = await drawWith({
      track,
      highlightLaps: [{ startIdx: 1, endIdx: 3, color: '#123456' }],
    })
    const widths = calls.filter((c) => c.method === 'set:lineWidth').map((c) => c.args[0])
    const colors = calls.filter((c) => c.method === 'set:strokeStyle').map((c) => c.args[0])
    expect(widths).toEqual([2, 3])
    expect(colors).toContain('#123456')
    expect(widths).not.toContain(5)
  })

  it('keeps the start/finish checker and outline black/white in the dark UI theme', async () => {
    const track = makeTrack(5)
    const line: LapLine = { a: { lat: 35, lon: 135 }, b: { lat: 35.0005, lon: 135 } }
    document.documentElement.style.setProperty('--color-text', '#e8eaed')
    document.documentElement.style.setProperty('--color-surface', '#181b21')
    try {
      const calls = await drawWith({ track, line })
      const fillStyles = calls.filter((c) => c.method === 'set:fillStyle').map((c) => c.args[0])
      const strokeStyles = calls.filter((c) => c.method === 'set:strokeStyle').map((c) => c.args[0])
      expect(fillStyles).toContain('#111111')
      expect(fillStyles).toContain('#ffffff')
      expect(strokeStyles).toContain('#111111')
      expect(strokeStyles).not.toContain('#e8eaed')
    } finally {
      document.documentElement.style.removeProperty('--color-text')
      document.documentElement.style.removeProperty('--color-surface')
    }
  })

  it('line + gates + extrema + cursor + overlay all drawn together: exact per-feature call counts', async () => {
    const track = makeTrack(5)
    const overlayTrack = makeTrack(4)
    const line: LapLine = { a: { lat: 35, lon: 135 }, b: { lat: 35.0005, lon: 135 } }
    const gates = [
      { line: { a: { lat: 35.0002, lon: 135 }, b: { lat: 35.0002, lon: 135.0005 } }, confirmed: true },
      { line: { a: { lat: 35.0003, lon: 135 }, b: { lat: 35.0003, lon: 135.0005 } }, confirmed: false },
    ]
    const extremaMarkers = [
      { lat: 35.0001, lon: 135.0001, value: 10, valueFrac: 0.2, kind: 'min' as const, label: '10' },
      { lat: 35.0003, lon: 135.0003, value: 90, valueFrac: 0.8, kind: 'max' as const, label: '90' },
    ]
    const calls = await drawWith({
      track,
      cursorIdx: 2,
      line,
      gates,
      extremaMarkers,
      overlayTracks: [{ id: 1, label: 'b', color: 'rgb(1,2,3)', track: overlayTrack, offset: { x: 0, y: 0 } }],
    })

    // Start/finish line: 2 endpoint handles, each 3 fillRect (bg square + 2
    // corner squares) + 1 strokeRect (outline) = 6 fillRect, 2 strokeRect
    // attributable to handles alone. The checkered band itself uses fill()
    // (polygon path), not fillRect, and a separate strokeRect never happens
    // elsewhere in draw() (gates/extrema use arc, not rect) — so these two
    // counts are exactly the start/finish handles.
    expect(calls.filter((c) => c.method === 'fillRect')).toHaveLength(6)
    expect(calls.filter((c) => c.method === 'strokeRect')).toHaveLength(2)

    // Text draw order, exactly as draw() emits it: gate numbers first (gate 0
    // then gate 1, "1"/"2"), then per extrema marker (min then max, in
    // extremaMarkers order) its OWN numbered glyph (each kind counts from 1,
    // so both markers here read "1") followed by its formatted value label.
    const fillTexts = calls.filter((c) => c.method === 'fillText').map((c) => c.args[0])
    expect(fillTexts).toEqual(['1', '2', '1', '10', '1', '90'])
    const strokeTexts = calls.filter((c) => c.method === 'strokeText').map((c) => c.args[0])
    expect(strokeTexts).toEqual(['10', '90'])

    // Cursor marker: exactly one arc(px[2], py[2], 5, 0, 2π) after everything else.
    const base = fitProjection([track, overlayTrack], 400, 300, 16)!
    const p2 = base.toPixel(track.lat[2], track.lon[2])
    const arcs = calls.filter((c) => c.method === 'arc')
    const cursorArc = arcs.at(-1)
    expect(cursorArc?.args).toEqual([round(p2.x), round(p2.y), 5, 0, round(Math.PI * 2)])

    // Overlay track: drawn faint, BEFORE the active track's own path — i.e. its
    // moveTo/lineTo calls precede the active track's full-range stroke. We
    // confirm by checking overlay's globalAlpha-styled stroke happened before
    // the last (cursor) arc and that a save/restore pair wraps it (draw()
    // wraps each overlay stroke in ctx.save()/ctx.restore()).
    // (save/restore aren't tracked individually above; assert indirectly via
    // strokeStyle including the overlay's own color at some point.)
    const strokeStyles = calls.filter((c) => c.method === 'set:strokeStyle').map((c) => c.args[0])
    expect(strokeStyles).toContain('rgb(1,2,3)')
  })
})

describe('TrackMap composite seams', () => {
  const pixel = (track: GpsTrack, i: number) => {
    const p = fitProjection(track, 400, 300, 16)!.toPixel(track.lat[i], track.lon[i])
    return [Math.round(p.x * 1000) / 1000, Math.round(p.y * 1000) / 1000]
  }

  it.each([
    { name: 'plain line', props: {} },
    { name: 'heatmap', props: { colorValues: Float64Array.from([1, 2, 3, 4, 5, 6]) } },
    { name: 'focus range', props: { focusRange: { startIdx: 0, endIdx: 5 } } },
  ])('$name never draws a connector into a later segment', async ({ props }) => {
    const track: GpsTrack = { ...makeTrack(6), seamRows: [3] }
    const calls = await drawWith({ track, ...props })
    const firstOfSecond = pixel(track, 3)
    const joined = calls.filter(
      (c) => c.method === 'lineTo' && c.args[0] === firstOfSecond[0] && c.args[1] === firstOfSecond[1],
    )
    expect(joined).toEqual([])
    expect(calls.some((c) => c.method === 'lineTo')).toBe(true)
  })
})
