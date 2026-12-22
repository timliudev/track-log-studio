<script setup lang="ts">
/**
 * F7 — editor for the user's RC3 analog/digital channel names. Renders nothing
 * unless a loaded file actually has such channels.
 */
import { computed, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { useFileStore } from '@/stores/fileStore'
import { useChannelAliasStore } from '@/stores/channelAliasStore'
import {
  MAX_ALIAS_NAME_LENGTH,
  MAX_ALIAS_PRESETS,
  MAX_ALIAS_UNIT_LENGTH,
  aliasableChannelRanges,
} from '@/domain/raceChrono/channelAliases'
import { formatMetricValue } from '@/domain/analysis/format'

const { t } = useI18n()
const fileStore = useFileStore()
const store = useChannelAliasStore()

const open = ref(false)

// Scans every sample once per change of the loaded files, never per keystroke.
const channels = computed(() => aliasableChannelRanges(fileStore.readySessions))

const rows = computed(() =>
  channels.value.map((c) => {
    const alias = store.aliases[c.name]
    const label = store.labelFor(c.name)
    return {
      ...c,
      alias: alias?.name ?? '',
      unit: alias?.unit ?? '',
      // Set only when the typed name clashed and had to be suffixed.
      renamedTo: alias?.name && label !== alias.name ? label : null,
    }
  }),
)

function presetLabel(name: string, index: number): string {
  return name || t('converter.channelAlias.defaultPresetName', { n: index + 1 })
}

const activeLabel = computed(() =>
  presetLabel(
    store.activePreset.name,
    store.presets.findIndex((p) => p.id === store.activePreset.id),
  ),
)

/** Commit on change, then write the stored (cleaned) text back into the box. */
function commit(event: Event, save: (value: string) => void, stored: () => string): void {
  const input = event.target as HTMLInputElement
  save(input.value)
  input.value = stored()
}

function onName(event: Event, channel: string): void {
  commit(
    event,
    (name) => store.setAlias(channel, { name }),
    () => store.aliases[channel]?.name ?? '',
  )
}

function onUnit(event: Event, channel: string): void {
  commit(
    event,
    (unit) => store.setAlias(channel, { unit }),
    () => store.aliases[channel]?.unit ?? '',
  )
}

function onRename(event: Event): void {
  commit(event, store.renamePreset, () => store.activePreset.name)
}

function onDelete(): void {
  const hasNames = Object.keys(store.aliases).length > 0
  if (
    hasNames &&
    !window.confirm(t('converter.channelAlias.deleteConfirm', { name: activeLabel.value }))
  ) {
    return
  }
  store.deletePreset()
}
</script>

<template>
  <details
    v-if="channels.length > 0"
    class="channel-alias"
    :open="open"
    @toggle="open = ($event.target as HTMLDetailsElement).open"
  >
    <summary>{{ t('converter.channelAlias.toggle') }}</summary>
    <div class="body">
      <p class="hint">{{ t('converter.channelAlias.hint') }}</p>

      <div class="preset-row">
        <label class="field">
          <span>{{ t('converter.channelAlias.preset') }}</span>
          <select
            name="alias-preset"
            :value="store.activePreset.id"
            @change="store.selectPreset(($event.target as HTMLSelectElement).value)"
          >
            <option v-for="(p, i) in store.presets" :key="p.id" :value="p.id">
              {{ presetLabel(p.name, i) }}
            </option>
          </select>
        </label>
        <label class="field">
          <span>{{ t('converter.channelAlias.presetName') }}</span>
          <input
            type="text"
            name="alias-preset-name"
            autocomplete="off"
            :maxlength="MAX_ALIAS_NAME_LENGTH"
            :value="store.activePreset.name"
            :placeholder="activeLabel"
            @change="onRename"
          />
        </label>
        <button
          type="button"
          class="new-preset"
          :disabled="store.presets.length >= MAX_ALIAS_PRESETS"
          @click="store.createPreset()"
        >
          {{ t('converter.channelAlias.newPreset') }}
        </button>
        <button type="button" class="delete-preset" @click="onDelete">
          {{ t('converter.channelAlias.deletePreset') }}
        </button>
      </div>

      <ul class="rows">
        <li v-for="row in rows" :key="row.name" class="row" :data-channel="row.name">
          <div class="identity">
            <code>{{ row.name }}</code>
            <span class="range">
              {{ t('converter.channelAlias.range') }}:
              <template v-if="row.min !== null && row.max !== null">
                {{ formatMetricValue(row.min) }} – {{ formatMetricValue(row.max) }}
              </template>
              <template v-else>{{ t('converter.channelAlias.noData') }}</template>
            </span>
          </div>
          <input
            type="text"
            class="name-input"
            :name="`alias-name-${row.name}`"
            autocomplete="off"
            :maxlength="MAX_ALIAS_NAME_LENGTH"
            :value="row.alias"
            :placeholder="t('converter.channelAlias.name')"
            :aria-label="t('converter.channelAlias.nameFor', { channel: row.name })"
            @change="onName($event, row.name)"
          />
          <input
            type="text"
            class="unit-input"
            :name="`alias-unit-${row.name}`"
            autocomplete="off"
            :maxlength="MAX_ALIAS_UNIT_LENGTH"
            :value="row.unit"
            :placeholder="t('converter.channelAlias.unit')"
            :aria-label="t('converter.channelAlias.unitFor', { channel: row.name })"
            @change="onUnit($event, row.name)"
          />
          <p v-if="row.renamedTo" class="duplicate" role="status">
            {{ t('converter.channelAlias.duplicate', { label: row.renamedTo }) }}
          </p>
        </li>
      </ul>
    </div>
  </details>
</template>

<style scoped>
.channel-alias {
  border-top: 1px solid var(--color-border);
  padding: calc(var(--space) * 1.5) 0 0;
}
.channel-alias summary {
  cursor: pointer;
  font-weight: 600;
  font-size: var(--text-lg);
}
.body {
  display: flex;
  flex-direction: column;
  gap: var(--space);
  margin-top: calc(var(--space) * 1.5);
}
.hint {
  margin: 0;
  font-size: var(--text-md);
  color: var(--color-text-muted);
  line-height: 1.5;
}
.preset-row {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-end;
  gap: 8px;
}
.field {
  display: flex;
  flex-direction: column;
  gap: 2px;
  flex: 1 1 140px;
  min-width: 0;
  font-size: var(--text-md);
  color: var(--color-text-muted);
}
input,
select,
button {
  background: var(--color-bg);
  color: var(--color-text);
  border: 1px solid var(--color-border);
  border-radius: var(--radius);
  padding: 5px 8px;
  font: inherit;
  min-width: 0;
}
button {
  cursor: pointer;
}
button:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}
.rows {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 6px;
  max-height: 50vh;
  overflow: auto;
}
.row {
  display: grid;
  grid-template-columns: minmax(0, 1.2fr) minmax(0, 1.4fr) minmax(0, 0.8fr);
  align-items: center;
  gap: 8px;
}
.identity {
  display: flex;
  flex-direction: column;
  min-width: 0;
}
.identity code {
  color: var(--color-accent);
  overflow-wrap: anywhere;
}
.range {
  font-size: var(--text-xs);
  color: var(--color-text-muted);
}
.duplicate {
  grid-column: 1 / -1;
  margin: 0;
  font-size: var(--text-md);
  color: var(--color-accent);
}
@media (any-pointer: coarse) {
  input,
  select,
  button,
  summary {
    min-height: 44px;
  }
}
</style>
