<script setup lang="ts">
import type { LlmSettings } from '@pulls.review/core/analyze'
import type { ModelOption } from '@pulls.review/core/llm'
import type { AgentInfo, DownloadProgress } from '../../desktop/mygo'
import ActionButton from '@antfu/design/components/Action/ActionButton.vue'
import ActionIconButton from '@antfu/design/components/Action/ActionIconButton.vue'
import FormField from '@antfu/design/components/Form/FormField.vue'
import FormTextarea from '@antfu/design/components/Form/FormTextarea.vue'
import FormTextInput from '@antfu/design/components/Form/FormTextInput.vue'
import { computed, ref, useTemplateRef } from 'vue'
import { useI18n } from 'vue-i18n'
import { useAcpAgents } from '../../desktop/acp-agents'
import { errorMessage } from '../../desktop/bridge'
import ModelPicker from './ModelPicker.vue'

/**
 * The "Coding agent" provider's form (`plans/12-mygo-desktop-acp.md`): which ACP agent the
 * desktop app runs, and which of its models. Only the `PR_DESKTOP` build renders it, so the
 * agent list it reads is always provided.
 *
 * The list mixes three ways to reach an agent - on `PATH`, a build the app downloaded, a
 * build it can download - plus the user's own commands. They are one list because to a
 * reviewer they are one choice: which agent reviews this diff.
 */
const props = defineProps<{
  llmSettings: LlmSettings
  /** The chosen agent's catalog (from `useLlmModels`); `null` while absent. */
  models: ModelOption[] | null
  modelsLoading?: boolean
  modelsError?: string
}>()

const emit = defineEmits<{
  'update:llmSettings': [value: LlmSettings]
}>()

const acp = useAcpAgents()!
const agents = computed(() => acp.agents.value)
const current = computed(() => agents.value?.find(agent => agent.id === props.llmSettings.acpAgent))

/** Whether an agent would start here as it is, with no download first. */
function ready(agent: AgentInfo): boolean {
  return agent.source !== 'installable' && agent.source !== 'missing'
}

/** The picker's first group: everything that runs here as it is, no download first. */
const installed = computed(() => (agents.value ?? []).filter(ready))

/**
 * The picker's second group: what a download would make runnable. The chosen agent leads even
 * when this machine has no build for it, because a choice that vanished from its own picker
 * reads as a bug rather than as "download it first".
 */
const downloadable = computed(() => {
  const list = (agents.value ?? []).filter(agent => agent.source === 'installable')
  const chosen = current.value
  return chosen && !ready(chosen) && !list.some(agent => agent.id === chosen.id)
    ? [chosen, ...list]
    : list
})

/** The ways the backend reaches an agent (`source` on `AgentInfo`). */
type AgentSource = 'path' | 'managed' | 'installable' | 'missing' | 'custom'

const { t } = useI18n()

/**
 * How an agent is reached, in the reviewer's words. Written out one key per line rather than
 * looked up in a `source -> key` map: the map was shorter, and `x18n check` cannot read
 * through it, so these six keys read as unused.
 */
function sourceLabel(source: string): string {
  switch (source as AgentSource) {
    case 'path':
      return t('settings.llm.acpSourcePath')
    case 'managed':
      return t('settings.llm.acpSourceManaged')
    case 'installable':
      return t('settings.llm.acpSourceInstallable')
    case 'missing':
      return t('settings.llm.acpSourceMissing')
    case 'custom':
      return t('settings.llm.acpSourceCustom')
    default:
      // A source this build does not know about: showing the backend's own word beats a lie.
      return source
  }
}

const busy = ref<'refresh' | 'install' | 'cache' | ''>('')
const progress = ref<DownloadProgress>()
const error = ref<string>()

async function guard(kind: typeof busy.value, run: () => Promise<void>) {
  busy.value = kind
  error.value = undefined
  try {
    await run()
  }
  catch (err) {
    error.value = errorMessage(err)
  }
  finally {
    busy.value = ''
    progress.value = undefined
  }
}

async function refresh() {
  await guard('refresh', () => acp.refreshRegistry())
}

/** A byte count to read, for a download whose server never announced its total. */
function readableBytes(bytes: number): string {
  return bytes < 1024 * 1024
    ? `${Math.round(bytes / 1024)} KB`
    : `${(bytes / 1024 / 1024).toFixed(1)} MB`
}

/**
 * The progress line. The package manager's own words when it prints them, else a share of a
 * total the server announced, else the size so far: a chunked download has no share to show,
 * and dividing by the length it announced (none) is how this showed `-7084441600%`.
 */
const progressText = computed(() => {
  const step = progress.value
  if (!step)
    return ''
  if (step.kind === 'done')
    return t('settings.llm.acpInstalled')
  if (step.message)
    return step.message
  if (step.kind === 'extracting')
    return t('settings.llm.acpExtracting')
  if (step.kind === 'installing')
    return t('settings.llm.acpInstalling')
  const label = t('settings.llm.acpDownloading')
  return step.total > 0
    ? `${label} ${Math.min(100, Math.round(step.received / step.total * 100))}%`
    : `${label} ${readableBytes(step.received)}`
})

/** Downloads this machine's build of the chosen agent, showing how far along it is. */
async function install(agent: AgentInfo) {
  await guard('install', () => acp.install(agent.id, step => progress.value = step))
}

async function clearCache() {
  await guard('cache', () => acp.clearCache(''))
}

function pick(agent: string) {
  // One agent's model ids mean nothing to another: switching resets to its default.
  emit('update:llmSettings', { ...props.llmSettings, acpAgent: agent, acpModel: '' })
}

const model = computed({
  get: () => props.llmSettings.acpModel,
  set: value => emit('update:llmSettings', { ...props.llmSettings, acpModel: value }),
})

// A custom agent is the escape hatch for an internal or experimental one: any command that
// speaks ACP over stdio. Its form is a plain disclosure: Settings has no room for a dialog.
const editorOpen = ref(false)
const draft = ref({ id: '', name: '', command: '', args: '', env: '' })

function editCustom(agent?: AgentInfo) {
  editorOpen.value = true
  const custom = agent && agent.source === 'custom' ? agent : undefined
  draft.value = {
    id: custom ? custom.id.replace(/^custom:/, '') : '',
    name: custom?.name ?? '',
    command: custom?.command ?? '',
    args: '',
    env: '',
  }
}

/** One per line, so a value with spaces needs no quoting rules of its own. */
function lines(value: string): string[] {
  return value.split('\n').map(line => line.trim()).filter(Boolean)
}

async function saveCustom() {
  await guard('refresh', async () => {
    await acp.saveCustom({
      id: draft.value.id || draft.value.name.toLowerCase().replace(/[^a-z0-9]+/g, '-'),
      name: draft.value.name,
      command: draft.value.command,
      args: lines(draft.value.args),
      env: lines(draft.value.env).flatMap((line) => {
        const at = line.indexOf('=')
        return at > 0 ? [{ name: line.slice(0, at), value: line.slice(at + 1) }] : []
      }),
    })
    editorOpen.value = false
  })
}

const host = useTemplateRef<HTMLElement>('host')
</script>

<template>
  <FormField :label="$t('settings.llm.acpAgent')">
    <p v-if="!agents" class="flex items-center gap-2 text-sm color-faint">
      <span class="i-ph:circle-notch animate-spin" aria-hidden="true" />
      {{ $t('settings.llm.agentDetecting') }}
    </p>
    <p v-else-if="!installed.length && !downloadable.length" class="text-sm color-faint">
      {{ $t('settings.llm.acpNone') }}
    </p>
    <div v-else ref="host" class="flex flex-col gap-2">
      <select
        :value="llmSettings.acpAgent"
        class="h-9 w-full border border-base rounded bg-raised px-2.5 text-sm outline-none focus-visible:ring-2 focus-visible:ring-primary-500/40"
        @change="pick(($event.target as HTMLSelectElement).value)"
      >
        <option value="" disabled>
          {{ $t('settings.llm.agentPick') }}
        </option>
        <optgroup v-if="installed.length" :label="$t('settings.llm.acpGroupReady')">
          <option v-for="agent in installed" :key="agent.id" :value="agent.id">
            {{ agent.name }} · {{ sourceLabel(agent.source) }}{{ agent.version ? ` (${agent.version})` : '' }}
          </option>
        </optgroup>
        <optgroup v-if="downloadable.length" :label="$t('settings.llm.acpSourceInstallable')">
          <option v-for="agent in downloadable" :key="agent.id" :value="agent.id">
            {{ agent.name }} · {{ sourceLabel(agent.source) }}{{ agent.version ? ` (${agent.version})` : '' }}
          </option>
        </optgroup>
      </select>
      <div v-if="current?.source === 'installable'" class="flex flex-wrap items-center gap-2">
        <ActionButton
          :disabled="busy !== ''"
          icon="i-ph:download-simple-duotone"
          @click="install(current!)"
        >
          {{ $t('settings.llm.acpDownload') }}
        </ActionButton>
        <span v-if="progress" class="max-w-full truncate text-xs font-mono op-fade">
          {{ progressText }}
        </span>
      </div>
      <p v-if="current" class="break-all text-xs font-mono op-fade">
        {{ current.command }}
      </p>
    </div>
    <template #description>
      {{ $t('settings.llm.acpHint') }}
      {{ current && !ready(current) ? $t('settings.llm.acpInstallHint') : '' }}
      <a v-if="current?.url" :href="current.url" target="_blank" rel="noopener" class="text-primary hover:underline">{{ current.name }}</a>
    </template>
  </FormField>

  <FormField v-if="llmSettings.acpAgent" :label="$t('settings.llm.model')">
    <ModelPicker
      v-model="model"
      :models="models"
      :loading="modelsLoading"
      :error="modelsError"
    />
  </FormField>

  <div class="flex flex-wrap items-center gap-2">
    <ActionButton :disabled="busy !== ''" icon="i-ph:arrows-clockwise-duotone" @click="refresh">
      {{ $t('settings.llm.acpRefresh') }}
    </ActionButton>
    <ActionButton :disabled="busy !== ''" icon="i-ph:trash-duotone" @click="clearCache">
      {{ $t('settings.llm.acpClearCache') }}
    </ActionButton>
    <ActionButton variant="text" icon="i-ph:plus-duotone" @click="editCustom()">
      {{ $t('settings.llm.acpCustom') }}
    </ActionButton>
  </div>

  <p v-if="error" class="text-sm color-warning">
    {{ error }}
  </p>

  <div v-if="editorOpen" class="flex flex-col gap-2 border border-base rounded-lg p-3">
    <p class="text-xs op-fade">
      {{ $t('settings.llm.acpCustomHint') }}
    </p>
    <FormTextInput v-model="draft.name" :placeholder="$t('settings.llm.acpCustomName')" />
    <FormTextInput v-model="draft.command" placeholder="/usr/local/bin/my-agent --acp" />
    <FormTextarea v-model="draft.args" :rows="2" :placeholder="$t('settings.llm.acpCustomArgs')" />
    <FormTextarea v-model="draft.env" :rows="2" placeholder="API_KEY=…" />
    <div class="flex items-center gap-2">
      <ActionButton
        variant="primary"
        :disabled="!draft.name || !draft.command || busy !== ''"
        @click="saveCustom"
      >
        {{ $t('common.save') }}
      </ActionButton>
      <ActionButton variant="text" @click="editorOpen = false">
        {{ $t('common.cancel') }}
      </ActionButton>
      <ActionIconButton
        v-for="agent in (agents ?? []).filter(item => item.source === 'custom')"
        :key="agent.id"
        icon="i-ph:x-duotone"
        :label="agent.name"
        @click="acp.deleteCustom(agent.id.replace(/^custom:/, ''))"
      />
    </div>
  </div>
</template>
