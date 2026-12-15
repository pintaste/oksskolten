import OpenAI from 'openai'
import { getSetting } from '../../db.js'
import type { LLMProvider } from './provider.js'
import { createOpenAICompatProvider } from './openai-compat.js'

let cachedApiKey = ''
let cachedBaseUrl = ''
let cachedClient: OpenAI | null = null

export function getMimoApiKey(): string {
  return getSetting('api_key.mimo') || ''
}

export function getMimoBaseUrl(): string {
  return getSetting('mimo.base_url') || 'https://api.mimo.ai/v1'
}

export function getMimoClient(): OpenAI {
  const apiKey = getMimoApiKey()
  const normalizedUrl = getMimoBaseUrl().replace(/\/+$/, '').replace(/\/v1$/, '') + '/v1'
  if (cachedClient && apiKey === cachedApiKey && normalizedUrl === cachedBaseUrl) return cachedClient
  cachedApiKey = apiKey
  cachedBaseUrl = normalizedUrl
  cachedClient = new OpenAI({
    baseURL: normalizedUrl,
    apiKey,
  })
  return cachedClient
}

export const mimoProvider: LLMProvider = createOpenAICompatProvider('mimo', getMimoClient, () => {
  if (!getSetting('api_key.mimo')) throw new Error('MIMO_KEY_NOT_SET')
})
