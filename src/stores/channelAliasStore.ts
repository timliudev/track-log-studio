import { defineStore } from 'pinia'
import { computed, ref, watch } from 'vue'
import {
  MAX_ALIAS_PRESETS,
  aliasUnit,
  cleanAliasName,
  cleanAliasUnit,
  defaultAliasState,
  resolveAliasLabels,
  sanitizeAliasState,
  type ChannelAlias,
  type ChannelAliasPreset,
  type ChannelAliasState,
} from '@/domain/raceChrono/channelAliases'
import { useFileStore } from '@/stores/fileStore'

/**
 * F7 — the user's RC3 channel naming presets (see
 * `domain/raceChrono/channelAliases.ts`) plus the display helpers every
 * channel label goes through.
 *
 * `.rcz` carries no stable device identifier (device ids are per-session
 * slots, `model` is a hardware type), so presets are not tied to a device:
 * the last active one is simply remembered.
 */

const STORAGE_KEY = 'tracklogstudio.channelAliases.v1'

function loadPersisted(): ChannelAliasState {
  try {
    const raw = localStorage.getItem(STORAGE_KEY)
    return raw ? sanitizeAliasState(JSON.parse(raw)) : defaultAliasState()
  } catch {
    return defaultAliasState()
  }
}

export const useChannelAliasStore = defineStore('channelAliases', () => {
  const fileStore = useFileStore()
  // Always replaced, never mutated in place.
  const state = ref<ChannelAliasState>(loadPersisted())

  watch(state, (value) => {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(value))
    } catch {
      // storage unavailable / quota — the names simply won't persist
    }
  })

  const presets = computed(() => state.value.presets)
  const activePreset = computed<ChannelAliasPreset>(
    () => presets.value.find((p) => p.id === state.value.activeId) ?? presets.value[0],
  )
  const aliases = computed(() => activePreset.value.aliases)

  // Display names are resolved against every loaded channel, so one channel
  // reads the same in every panel.
  const loadedNames = computed(
    () => new Set(fileStore.readySessions.flatMap((s) => s.channels.map((c) => c.name))),
  )
  const labels = computed(() => resolveAliasLabels(aliases.value, loadedNames.value))

  function labelFor(name: string): string {
    return labels.value.get(name) ?? name
  }

  function unitFor(name: string, sourceUnit: string | undefined): string | undefined {
    return aliasUnit(aliases.value, name, sourceUnit)
  }

  /** A `SearchableSelect` option. A renamed channel keeps its raw name as the
   *  model value and, lacking a description, shows it as one (searchable). */
  function optionFor(channel: { name: string; description?: string }): {
    name: string
    value?: string
    description?: string
  } {
    const label = labels.value.get(channel.name)
    if (label === undefined) return { name: channel.name, description: channel.description }
    return { name: label, value: channel.name, description: channel.description ?? channel.name }
  }

  function updateActive(patch: (preset: ChannelAliasPreset) => ChannelAliasPreset): void {
    const id = activePreset.value.id
    state.value = sanitizeAliasState({
      activeId: id,
      presets: presets.value.map((p) => (p.id === id ? patch(p) : p)),
    })
  }

  /** Set the name and/or unit of one channel; clearing both removes it. */
  function setAlias(channel: string, patch: Partial<ChannelAlias>): void {
    updateActive((preset) => {
      const current = preset.aliases[channel] ?? { name: '', unit: '' }
      const next = {
        name: patch.name === undefined ? current.name : cleanAliasName(patch.name),
        unit: patch.unit === undefined ? current.unit : cleanAliasUnit(patch.unit),
      }
      return { ...preset, aliases: { ...preset.aliases, [channel]: next } }
    })
  }

  function selectPreset(id: string): void {
    if (presets.value.some((p) => p.id === id)) state.value = { presets: presets.value, activeId: id }
  }

  function createPreset(): void {
    if (presets.value.length >= MAX_ALIAS_PRESETS) return
    const used = new Set(presets.value.map((p) => p.id))
    let n = 1
    while (used.has(`p${n}`)) n++
    const id = `p${n}`
    state.value = { activeId: id, presets: [...presets.value, { id, name: '', aliases: {} }] }
  }

  function renamePreset(name: string): void {
    updateActive((preset) => ({ ...preset, name: cleanAliasName(name) }))
  }

  /** Delete the active preset; deleting the only one leaves a blank one. */
  function deletePreset(): void {
    const id = activePreset.value.id
    state.value = sanitizeAliasState({ presets: presets.value.filter((p) => p.id !== id) })
  }

  /** Replace everything with an imported settings bundle's presets. */
  function applyImported(imported: ChannelAliasState): void {
    state.value = sanitizeAliasState(imported)
  }

  return {
    state,
    presets,
    activePreset,
    aliases,
    labelFor,
    unitFor,
    optionFor,
    setAlias,
    selectPreset,
    createPreset,
    renamePreset,
    deletePreset,
    applyImported,
  }
})
