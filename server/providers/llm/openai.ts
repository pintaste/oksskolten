import OpenAI from 'openai'
import { getSetting } from '../../db.js'
import type { LLMProvider } from './provider.js'
import { createOpenAICompatProvider } from './openai-compat.js'

let cachedKey = ''
let cachedBaseUrl = ''
let cachedClient: OpenAI | null = null

export function getOpenAIBaseUrl(): string {
  return getSetting('openai.base_url') || 'https://api.openai.com/v1'
}

export function getOpenAIClient(): OpenAI {
  const key = getSetting('api_key.openai') || ''
  const baseUrl = getOpenAIBaseUrl()
  if (cachedClient && key === cachedKey && baseUrl === cachedBaseUrl) return cachedClient
  cachedKey = key
  cachedBaseUrl = baseUrl
  cachedClient = new OpenAI({ apiKey: key, baseURL: baseUrl })
  return cachedClient
}

export const openaiProvider: LLMProvider = createOpenAICompatProvider('openai', getOpenAIClient, () => {
  if (!getSetting('api_key.openai')) throw new Error('OPENAI_KEY_NOT_SET')
})
