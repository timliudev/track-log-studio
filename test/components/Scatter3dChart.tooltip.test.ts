// @vitest-environment happy-dom
// Channel names come from user files (e.g. a CSV header row) and the ECharts
// tooltip is rendered as HTML, so every name has to be escaped.
import { describe, expect, it, vi } from 'vitest'
import { mount } from '@vue/test-utils'

const { setOption } = vi.hoisted(() => ({ setOption: vi.fn() }))
vi.mock('echarts/core', () => ({
  use: () => {},
  init: () => ({ setOption, resize: () => {}, dispose: () => {} }),
}))
vi.mock('echarts/components', () => ({ TooltipComponent: {} }))
vi.mock('echarts/renderers', () => ({ CanvasRenderer: {} }))
vi.mock('echarts-gl', () => ({}))

import Scatter3dChart from '@/features/analyzer/Scatter3dChart.vue'

const EVIL = '<img src=x onerror=alert(1)>'

describe('Scatter3dChart tooltip', () => {
  it('escapes the series name and all three channel names', () => {
    const wrapper = mount(Scatter3dChart, {
      props: {
        series: [{ points: [[1, 2]], colorValues: [3], color: '#000', name: `${EVIL}s` }],
        xName: `${EVIL}x`,
        yName: `${EVIL}y`,
        zName: `${EVIL}z`,
      },
    })
    const option = setOption.mock.calls[0]![0] as {
      tooltip: { formatter: (p: { seriesName?: string; value?: unknown[] }) => string }
    }
    const html = option.tooltip.formatter({ seriesName: `${EVIL}s`, value: [1, 2, 3] })

    const el = document.createElement('div')
    el.innerHTML = html
    expect(el.querySelector('img')).toBeNull()
    expect(el.textContent).toBe(`${EVIL}s${EVIL}x: 1.00${EVIL}y: 2.00${EVIL}z: 3.00`)
    wrapper.unmount()
  })
})
