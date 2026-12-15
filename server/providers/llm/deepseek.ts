import OpenAI from 'openai'
import { getSetting } from '../../db.js'
import type { LLMProvider } from './provider.js'
import { createOpenAICompatProvider } from './openai-compat.js'

let cachedApiKey = ''
let cachedBaseUrl = ''
let cachedClient: OpenAI | null = null

export function getDeepSeekApiKey(): string {
  return getSetting('api_key.deepseek') || ''
}

export function getDeepSeekBaseUrl(): string {
  return getSetting('deepseek.base_url') || 'https://api.deepseek.com/v1'
}

export function getDeepSeekClient(): OpenAI {
  const apiKey = getDeepSeekApiKey()
  const normalizedUrl = getDeepSeekBaseUrl().replace(/\/+$/, '').replace(/\/v1$/, '') + '/v1'
  if (cachedClient && apiKey === cachedApiKey && normalizedUrl === cachedBaseUrl) return cachedClient
  cachedApiKey = apiKey
  cachedBaseUrl = normalizedUrl
  cachedClient = new OpenAI({
    baseURL: normalizedUrl,
    apiKey,
  })
  return cachedClient
}

export const deepseekProvider: LLMProvider = createOpenAICompatProvider('deepseek', getDeepSeekClient, () => {
  if (!getSetting('api_key.deepseek')) throw new Error('DEEPSEEK_KEY_NOT_SET')
})
