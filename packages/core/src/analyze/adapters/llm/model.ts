import type { Api, Model } from '@earendil-works/pi-ai'
import type { LlmSettings } from './settings'

export interface ResolvedModel {
  model: Model<Api>
  apiKey: string
}

function customModel(id: string, api: Api, provider: string, baseUrl: string): Model<Api> {
  return {
    id,
    name: id,
    api,
    provider,
    baseUrl,
    reasoning: false,
    input: ['text'],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 128_000,
    maxTokens: 16_000,
  }
}

/**
 * Resolves the model to call: only the explicitly selected provider is used,
 * even when several tokens are configured. `undefined` means the selected
 * provider has no token - or runs out of process (`local-agent`, `acp`), so it is
 * never called directly.
 */
export function resolveModel(llm: LlmSettings): ResolvedModel | undefined {
  switch (llm.provider) {
    // Never called from here: the devframe CLI runs the agent (`local-agent`), and the
    // desktop app's Go backend speaks ACP to it (`acp`).
    case 'local-agent':
    case 'acp':
      return undefined

    case 'gateway':
      return llm.gatewayToken
        ? { model: customModel(llm.gatewayModel, 'anthropic-messages', 'vercel-ai-gateway', 'https://ai-gateway.vercel.sh'), apiKey: llm.gatewayToken }
        : undefined

    case 'anthropic':
      return llm.anthropicApiKey
        ? { model: customModel(llm.anthropicModel, 'anthropic-messages', 'anthropic', 'https://api.anthropic.com'), apiKey: llm.anthropicApiKey }
        : undefined

    case 'openai-compatible': {
      if (!llm.openaiApiKey)
        return undefined
      const api = llm.openaiProtocol === 'responses' ? 'openai-responses' : 'openai-completions'
      return { model: customModel(llm.openaiModel, api, 'openai-compatible', llm.openaiBaseUrl), apiKey: llm.openaiApiKey }
    }
  }
}
