import type { InjectionKey, Ref } from 'vue'
import type { AgentInfo, AgentModel, CustomAgent, DownloadProgress } from './mygo'
import { inject } from 'vue'

/**
 * The ACP agents this machine can run, and the operations Settings offers over them
 * (`plans/12-mygo-desktop-acp.md`). Provided by `installDesktop` only; the provider's form
 * reads it through `useAcpAgents()`, so an app without the desktop backend (the site, the
 * embed) has no agent list and renders the provider as unavailable instead of pretending.
 *
 * Agents are named by spec - `acp:<registry id>` or `custom:<id>` - because one agent can be
 * the same registry entry reached three ways (on `PATH`, downloaded, downloadable).
 */
export interface AcpAgents {
  /** Every agent, labelled with how it would run here; `undefined` until the backend answers. */
  agents: Ref<AgentInfo[] | undefined>
  /** One agent's models, from a probe session; `[]` when it reports none. */
  models: (agent: string) => Promise<AgentModel[]>
  refreshRegistry: () => Promise<void>
  /** Downloads an agent's build for this machine, reporting each step. */
  install: (agent: string, onProgress: (step: DownloadProgress) => void) => Promise<void>
  /** Deletes the builds the app downloaded; `''` deletes all of them. */
  clearCache: (agent: string) => Promise<void>
  saveCustom: (agent: CustomAgent) => Promise<void>
  deleteCustom: (id: string) => Promise<void>
}

export const acpAgentsKey: InjectionKey<AcpAgents> = Symbol('acp-agents')

export function useAcpAgents(): AcpAgents | undefined {
  return inject(acpAgentsKey, undefined)
}
