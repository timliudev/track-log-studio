import { describe, expect, it } from 'vitest'
import { baseCompile } from '@intlify/message-compiler'
import { createI18n } from 'vue-i18n'
import en from '@/i18n/locales/en'
import zhHant from '@/i18n/locales/zh-Hant'

function flatten(node: unknown, prefix = '', out = new Map<string, string>()): Map<string, string> {
  if (typeof node === 'string') out.set(prefix, node)
  else {
    for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
      flatten(v, prefix ? `${prefix}.${k}` : k, out)
    }
  }
  return out
}

const locales = { en: flatten(en), 'zh-Hant': flatten(zhHant) }

describe('locale messages', () => {
  it.each(Object.entries(locales))('%s: every message compiles', (_name, messages) => {
    const failures: string[] = []
    for (const [key, message] of messages) {
      try {
        baseCompile(message, {
          onError: (error) => failures.push(`${key}: ${error.message} — ${message}`),
        })
      } catch (error) {
        failures.push(`${key}: ${(error as Error).message} — ${message}`)
      }
    }
    expect(failures).toEqual([])
  })

  // `@` (linked message) and `|` (plural) compile in some positions but then
  // render as something else entirely; none of our messages means either.
  it.each(Object.entries(locales))('%s: no unescaped @ or | syntax', (_name, messages) => {
    const offenders = [...messages].filter(([, m]) => /[@|]/.test(m.replace(/\{'[^']*'\}/g, '')))
    expect(offenders).toEqual([])
  })

  it('both locales have the same keys', () => {
    expect([...locales.en.keys()].sort()).toEqual([...locales['zh-Hant'].keys()].sort())
  })
})

describe('en: counts read correctly for one lap', () => {
  const t = createI18n({ legacy: false, locale: 'en', messages: { en } }).global.t

  it.each(['lapBandExcluded', 'lapDistanceBandExcluded', 'sectorInvalidCount'])('%s', (key) => {
    expect(t(`analyzer.${key}`, { x: 1 })).not.toMatch(/\b1 laps\b/)
  })
})
