import OpenAI from 'openai'
import { getSetting } from '../../db.js'
import type { LLMProvider } from './provider.js'
import { createOpenAICompatProvider } from './openai-compat.js'

let cachedBaseUrl = ''
let cachedHeaders = ''
let cachedClient: OpenAI | null = null

export function getOllamaBaseUrl(): string {
  return getSetting('ollama.base_url') || process.env.OLLAMA_BASE_URL || 'http://localhost:11434'
}

export function getOllamaCustomHeaders(): Record<string, string> {
  const raw = getSetting('ollama.custom_headers')
  if (!raw) return {}
  try { return JSON.parse(raw) } catch { return {} }
}

export function getOllamaClient(): OpenAI {
  const baseUrl = getOllamaBaseUrl()
  const headersJson = getSetting('ollama.custom_headers') || ''
  if (cachedClient && baseUrl === cachedBaseUrl && headersJson === cachedHeaders) return cachedClient
  cachedBaseUrl = baseUrl
  cachedHeaders = headersJson
  const customHeaders = headersJson ? getOllamaCustomHeaders() : {}
  cachedClient = new OpenAI({
    baseURL: `${baseUrl}/v1`,
    apiKey: 'ollama',  // Ollama ignores this but the SDK requires it
    defaultHeaders: customHeaders,
  })
  return cachedClient
}

export const ollamaProvider: LLMProvider = createOpenAICompatProvider('ollama', getOllamaClient, () => {
  // no-op: no API key needed (same pattern as claude-code)
})
