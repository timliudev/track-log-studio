// @vitest-environment happy-dom
import { beforeEach, describe, expect, it } from 'vitest'
import { defineComponent, nextTick } from 'vue'
import { mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { createI18n } from 'vue-i18n'
import { useLocale } from '@/composables/useLocale'
import { useSettingsStore } from '@/stores/settingsStore'

beforeEach(() => setActivePinia(createPinia()))

describe('useLocale — <html lang>', () => {
  it('follows the effective UI language', async () => {
    document.documentElement.lang = 'zh-Hant'
    const settings = useSettingsStore()
    settings.localePref = 'en'
    mount(
      defineComponent({ setup: () => { useLocale(); return () => null } }),
      { global: { plugins: [createI18n({ legacy: false, locale: 'zh-Hant', messages: {} })] } },
    )
    expect(document.documentElement.lang).toBe('en')

    settings.localePref = 'zh-Hant'
    await nextTick()
    expect(document.documentElement.lang).toBe('zh-Hant')
  })
})
