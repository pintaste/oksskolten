import OpenAI from 'openai'
import { getSetting } from '../../db.js'
import type { LLMProvider } from './provider.js'
import { createOpenAICompatProvider } from './openai-compat.js'

let cachedBaseUrl = ''
let cachedApiKey = ''
let cachedClient: OpenAI | null = null

export function getVllmBaseUrl(): string {
  return getSetting('vllm.base_url') || process.env.VLLM_BASE_URL || 'http://localhost:8000'
}

export function getVllmApiKey(): string {
  return getSetting('api_key.vllm') || ''
}

export function getVllmClient(): OpenAI {
  const baseUrl = getVllmBaseUrl()
  const apiKey = getVllmApiKey()
  if (cachedClient && baseUrl === cachedBaseUrl && apiKey === cachedApiKey) return cachedClient
  cachedBaseUrl = baseUrl
  cachedApiKey = apiKey
  cachedClient = new OpenAI({
    baseURL: baseUrl.replace(/\/+$/, '') + '/v1',
    apiKey: apiKey || 'vllm', // Required by SDK even if not used by vLLM
  })
  return cachedClient
}

export const vllmProvider: LLMProvider = createOpenAICompatProvider('vllm', getVllmClient, () => {
  // API key is optional for vLLM
})
