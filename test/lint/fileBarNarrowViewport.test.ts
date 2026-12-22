import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

/**
 * 375px overflow guards for FileBar. happy-dom does no layout, so these assert
 * the CSS source (same approach as mapOverlayButtonSizing.test.ts); the painted
 * result still needs a real browser.
 */
const src = readFileSync(join(__dirname, '..', '..', 'src', 'components', 'FileBar.vue'), 'utf-8')

function ruleBody(selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const match = new RegExp(`(?:^|\\n)\\s*${escaped}\\s*\\{([^}]*)\\}`).exec(src)
  if (!match) throw new Error(`rule not found: ${selector}`)
  return match[1]
}

describe('FileBar file chip', () => {
  it('wraps its controls instead of growing past the bar (multi-session record)', () => {
    expect(ruleBody('.pill')).toMatch(/flex-wrap:\s*wrap/)
    expect(ruleBody('.pill')).toMatch(/max-width:\s*100%/)
  })

  it('gets a row of its own rather than being squeezed beside the load button', () => {
    expect(ruleBody('.pills')).toMatch(/flex:\s*1 1 260px/)
    expect(ruleBody('.pills')).toMatch(/min-width:\s*0/)
  })
})

describe('FileBar supported-formats popover', () => {
  it('spans the bar on a narrow screen instead of hanging from the ⓘ button', () => {
    const narrow = /@media \(max-width: 640px\)\s*\{([\s\S]*?\})\s*\}/.exec(src)?.[1] ?? ''
    expect(narrow).toMatch(/\.sources\s*\{[^}]*position:\s*static/)
    expect(narrow).toMatch(/\.sources-panel\s*\{[^}]*left:\s*8px;[^}]*right:\s*8px;[^}]*width:\s*auto/)
  })
})
