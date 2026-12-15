import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify'
import { z } from 'zod'
import {
  getSetting,
  getSettings,
  upsertSetting,
  deleteSetting,
  getRetentionStats,
  purgeExpiredArticles,
  getDb,
} from '../db.js'
import { requireJson, getAuthUser } from '../auth.js'
import { getModelValues } from '../../shared/models.js'
import {
  getStoredCustomProviders,
  getStoredRawProviders,
  getCustomProviderModels,
  getCustomProviderConfig,
  CustomApiFormat,
  CUSTOM_PROVIDER_ID_RE,
  PROVIDER_LIST_KEY,
  generateCustomProviderId,
  API_KEY_PREFIX,
  isCustomProviderId,
} from '../providers/llm/custom.js'
import { assertSafeUrl, safeFetch } from '../fetcher/ssrf.js'
import { extractByDotPath } from '../fetcher/article-images.js'
import { getMonthlyUsage } from '../providers/translate/google-translate.js'
import { getDeeplMonthlyUsage } from '../providers/translate/deepl.js'
import { parseOrBadRequest } from '../lib/validation.js'

const ProfileBody = z.object({
  account_name: z.string().optional(),
  avatar_seed: z.string().nullable().optional(),
  language: z.enum(['ja', 'en', 'zh'], { error: 'language must be "ja", "en", or "zh"' }).optional(),
})

const ProviderParams = z.object({ provider: z.string() })
const ApiKeyBody = z.object({ apiKey: z.string().optional() })

const PREF_ALLOWED = {
  'appearance.color_theme': null,
  'reading.date_mode': ['relative', 'absolute'],
  'reading.auto_mark_read': ['on', 'off'],
  'reading.unread_indicator': ['on', 'off'],
  'reading.internal_links': ['on', 'off'],
  'reading.show_thumbnails': ['on', 'off'],
  'reading.show_feed_activity': ['on', 'off'],
  'reading.chat_position': ['fab', 'inline'],
  'reading.article_open_mode': ['page', 'overlay', 'split'],
  'reading.category_unread_only': ['on', 'off'],
  'reading.keyboard_navigation': ['on', 'off'],
  'reading.keybindings': null,
  'appearance.mascot': ['off', 'dream-puff', 'sleepy-giant'],
  'appearance.highlight_theme': null,
  'appearance.font_family': null,
  'appearance.list_layout': ['list', 'card', 'magazine', 'compact'],
  'chat.provider': ['anthropic', 'gemini', 'openai', 'claude-code', 'ollama', 'vllm', 'deepseek', 'mimo', 'custom'],
  'chat.model': null,
  'summary.provider': ['anthropic', 'gemini', 'openai', 'claude-code', 'ollama', 'vllm', 'deepseek', 'mimo', 'custom'],
  'summary.model': null,
  'summary.max_tokens': null,
  'summary.auto': ['on', 'off'],
  'summary.target_lang': ['ja', 'en', 'zh'],
  'translate.auto': ['on', 'off'],
  'translate.title_auto': ['on', 'off'],
  'translate.provider': ['anthropic', 'gemini', 'openai', 'claude-code', 'ollama', 'vllm', 'google-translate', 'deepl', 'deepseek', 'mimo', 'custom'],
  'translate.model': null,
  'translate.max_tokens': null,
  'translate.target_lang': ['ja', 'en', 'zh'],
  'translate.source_lang': ['ja', 'en', 'zh'],
  'ollama.base_url': null,
  'ollama.custom_headers': null,
  'vllm.base_url': null,
  'custom_themes': null,
  'retention.enabled': ['on', 'off'],
  'retention.read_days': null,
  'retention.unread_days': null,
  'custom.base_url': null,
  'custom.name': null,
  'custom.models': null,
  'anthropic.base_url': null,
  'deepseek.base_url': null,
  'mimo.base_url': null,
  'openai.base_url': null,
  'gemini.base_url': null,
} satisfies Record<string, string[] | null>
type PrefKey = keyof typeof PREF_ALLOWED
const PREF_KEYS = Object.keys(PREF_ALLOWED) as PrefKey[]

const isCustomProviderIdValue = isCustomProviderId

function getCustomProviderApiKeySettingKey(providerId: string): string | null {
  if (providerId === 'custom') return 'api_key.custom'
  if (!CUSTOM_PROVIDER_ID_RE.test(providerId)) return null
  return `${API_KEY_PREFIX}${providerId}`
}

function getAllCustomProvidersForSettings(): Array<{ id: string; name: string; baseUrl: string; models: string[]; apiFormat: CustomApiFormat; configured: boolean }> {
  return getStoredCustomProviders().map(provider => ({
    ...provider,
    configured: !!getSetting(getCustomProviderApiKeySettingKey(provider.id) || ''),
  }))
}

function readStoredCustomProviders(): ReturnType<typeof getStoredCustomProviders> {
  return getStoredRawProviders().filter(item => item.id !== 'custom')
}

function normalizeCustomModels(models: string[]): string[] {
  const unique = new Set<string>()
  const result: string[] = []
  for (const model of models) {
    const value = String(model || '').trim()
    if (!value || unique.has(value)) continue
    unique.add(value)
    result.push(value)
  }
  return result
}

function persistCustomProviders(providers: ReturnType<typeof readStoredCustomProviders>): void {
  if (providers.length === 0) {
    deleteSetting(PROVIDER_LIST_KEY)
    return
  }
  upsertSetting(PROVIDER_LIST_KEY, JSON.stringify(providers))
}

const PROVIDER_MODEL_PAIRS: Array<{ providerKey: PrefKey; modelKey: PrefKey }> = [
  { providerKey: 'chat.provider', modelKey: 'chat.model' },
  { providerKey: 'summary.provider', modelKey: 'summary.model' },
  { providerKey: 'translate.provider', modelKey: 'translate.model' },
]

function validateProviderModel(body: Record<string, unknown>): string | null {
  for (const { providerKey, modelKey } of PROVIDER_MODEL_PAIRS) {
    const model = body[modelKey] !== undefined ? String(body[modelKey]) : getSetting(modelKey)
    const provider = body[providerKey] !== undefined ? String(body[providerKey]) : getSetting(providerKey)
    if (!model || !provider) continue
    if (isCustomProviderIdValue(provider)) {
      const customModels = getCustomProviderModels(provider)
      if (!customModels.length) {
        return `Custom provider ${provider} has no configured models`
      }
      if (customModels.length > 0 && !customModels.includes(model)) {
        return `Model ${model} is not enabled for provider ${provider}`
      }
      continue
    }
    if (provider === 'custom') {
      const customModels = getCustomProviderModels('custom')
      if (!customModels.length) {
        return 'Custom provider has no configured models'
      }
      if (!customModels.includes(model)) {
        return `Model ${model} is not enabled for provider ${provider}`
      }
      continue
    }
    // google-translate, deepl, ollama, deepseek, and vllm have no static model list
    if (provider === 'google-translate' || provider === 'deepl' || provider === 'ollama' || provider === 'deepseek' || provider === 'vllm') continue
    // claude-code uses anthropic model IDs
    const effectiveProvider = provider === 'claude-code' ? 'anthropic' : provider
    const allowedModels = getModelValues(effectiveProvider)
    if (allowedModels.length > 0 && !allowedModels.includes(model)) {
      return `Model ${model} is not valid for provider ${provider}`
    }
  }
  return null
}

export async function settingsRoutes(api: FastifyInstance): Promise<void> {
  api.get('/api/settings/profile', async (request, reply) => {
    const authEmail = getAuthUser(request) ?? 'localhost'
    let accountName = getSetting('profile.account_name')
    if (!accountName) {
      accountName = authEmail
      upsertSetting('profile.account_name', accountName)
    }
    const avatarSeed = getSetting('profile.avatar_seed') || null
    const language = getSetting('general.language') ?? null
    reply.send({ account_name: accountName, avatar_seed: avatarSeed, language, email: authEmail })
  })

  api.patch(
    '/api/settings/profile',
    { preHandler: [requireJson] },
    async (request, reply) => {
      const body = parseOrBadRequest(ProfileBody, request.body, reply)
      if (!body) return
      if (body.account_name === undefined && body.avatar_seed === undefined && body.language === undefined) {
        reply.status(400).send({ error: 'No fields to update' })
        return
      }
      if (body.account_name !== undefined) {
        const name = body.account_name.trim()
        if (!name) {
          reply.status(400).send({ error: 'account_name must not be empty' })
          return
        }
        upsertSetting('profile.account_name', name)
      }
      if (body.avatar_seed !== undefined) {
        upsertSetting('profile.avatar_seed', body.avatar_seed || '')
      }
      if (body.language !== undefined) {
        upsertSetting('general.language', body.language)
      }
      const accountName = getSetting('profile.account_name')!
      const avatarSeed = getSetting('profile.avatar_seed') || null
      const language = getSetting('general.language') ?? null
      reply.send({ account_name: accountName, avatar_seed: avatarSeed, language })
    },
  )

  // --- Preferences endpoints ---

  api.get('/api/settings/preferences', async (_request, reply) => {
    reply.send(getSettings(PREF_KEYS))
  })

  const handlePrefsUpdate = async (request: FastifyRequest, reply: FastifyReply) => {
    const body = request.body as Record<string, unknown> // dynamic keys, validated per-field below

    // Validate provider-model consistency before saving
    const validationError = validateProviderModel(body)
    if (validationError) {
      reply.status(400).send({ error: validationError })
      return
    }

    const writes: Array<{ key: PrefKey; value: string | null }> = []
    for (const key of PREF_KEYS) {
      if (body[key] === undefined) continue
      const value = String(body[key])
      if (value === '') {
        writes.push({ key, value: null })
        continue
      }
      // Custom validation for keybindings JSON
      if (key === 'reading.keybindings') {
        try {
          const parsed = JSON.parse(value)
          const validKeys = new Set(['next', 'prev', 'bookmark', 'openExternal'])
          const keys = Object.keys(parsed)
          if (keys.length !== 4 || !keys.every(k => validKeys.has(k))) {
            reply.status(400).send({ error: 'Invalid keybindings: keys must be next, prev, bookmark, openExternal' })
            return
          }
          const PRINTABLE_RE = /^[!-~]$/
          const vals = Object.values(parsed) as string[]
          if (!vals.every(v => typeof v === 'string' && PRINTABLE_RE.test(v))) {
            reply.status(400).send({ error: 'Invalid keybindings: values must be single printable ASCII characters' })
            return
          }
          if (new Set(vals).size !== vals.length) {
            reply.status(400).send({ error: 'Invalid keybindings: duplicate key assignments are not allowed' })
            return
          }
        } catch {
          reply.status(400).send({ error: 'Invalid keybindings: must be valid JSON' })
          return
        }
        writes.push({ key, value })
        continue
      }
      const allowed = PREF_ALLOWED[key]
      if (key.endsWith('.provider') && allowed) {
        if (!allowed.includes(value)) {
          if (isCustomProviderIdValue(value) && getCustomProviderConfig(value)) {
            writes.push({ key, value })
            continue
          }
          reply.status(400).send({ error: `Invalid value for ${key}` })
          return
        }
      } else if (allowed && !allowed.includes(value)) {
        reply.status(400).send({ error: `Invalid value for ${key}` })
        return
      }
      // Validate retention days: must be a positive integer
      if (key === 'retention.read_days' || key === 'retention.unread_days') {
        const parsed = z.coerce.number().int().min(1).max(9999).safeParse(value)
        if (!parsed.success) {
          reply.status(400).send({ error: `${key} must be a positive integer (1-9999)` })
          return
        }
      }
      // Validate AI max tokens: must be a positive integer
      if (key === 'summary.max_tokens' || key === 'translate.max_tokens') {
        const parsed = z.coerce.number().int().min(1).max(200000).safeParse(value)
        if (!parsed.success) {
          reply.status(400).send({ error: `${key} must be a positive integer (1-200000)` })
          return
        }
      }
      writes.push({ key, value })
    }
    if (writes.length === 0) {
      reply.status(400).send({ error: 'No valid fields to update' })
      return
    }
    getDb().transaction(() => {
      for (const { key, value } of writes) {
        if (value === null) deleteSetting(key)
        else upsertSetting(key, value)
      }
    })()
    reply.send(getSettings(PREF_KEYS))
  }

  api.patch('/api/settings/preferences', { preHandler: [requireJson] }, handlePrefsUpdate)
  api.post('/api/settings/preferences', { preHandler: [requireJson] }, handlePrefsUpdate)

  // --- Image storage settings ---

  api.get('/api/settings/image-storage', async (_request, reply) => {
    const enabled = getSetting('images.enabled') ?? null
    const mode = getSetting('images.storage') ?? 'local'
    const storagePath = getSetting('images.storage_path') ?? null
    const maxSizeMb = getSetting('images.max_size_mb') ?? null
    const url = getSetting('images.upload_url') ?? ''
    const headersRaw = getSetting('images.upload_headers')
    const fieldName = getSetting('images.upload_field') ?? 'image'
    const respPath = getSetting('images.upload_resp_path') ?? ''
    const healthcheckUrl = getSetting('images.healthcheck_url') ?? ''
    reply.send({
      'images.enabled': enabled,
      mode,
      url,
      headersConfigured: !!headersRaw,
      fieldName,
      respPath,
      healthcheckUrl,
      'images.storage_path': storagePath,
      'images.max_size_mb': maxSizeMb,
    })
  })

  api.patch(
    '/api/settings/image-storage',
    { preHandler: [requireJson] },
    async (request, reply) => {
      const body = request.body as Record<string, unknown> // dynamic keys, validated per-field below

      const writes: Array<{ key: string; value: string | null }> = []

      // Validate ALL fields before committing any setting
      if (body['images.enabled'] !== undefined) {
        const val = String(body['images.enabled'])
        writes.push({ key: 'images.enabled', value: val === '' ? null : val })
      }
      if (body['images.storage_path'] !== undefined) {
        const val = String(body['images.storage_path']).trim()
        writes.push({ key: 'images.storage_path', value: val === '' ? null : val })
      }
      if (body['images.max_size_mb'] !== undefined) {
        const val = String(body['images.max_size_mb']).trim()
        if (val === '') {
          writes.push({ key: 'images.max_size_mb', value: null })
        } else {
          const num = Number(val)
          if (isNaN(num) || num <= 0 || num > 100) {
            reply.status(400).send({ error: 'max_size_mb must be 1-100' })
            return
          }
          writes.push({ key: 'images.max_size_mb', value: val })
        }
      }

      // Remote upload keys
      if (body.mode !== undefined) {
        const mode = String(body.mode)
        if (mode !== 'local' && mode !== 'remote') {
          reply.status(400).send({ error: 'mode must be "local" or "remote"' })
          return
        }
        writes.push({ key: 'images.storage', value: mode })
      }
      if (body.url !== undefined) {
        const urlVal = String(body.url).trim()
        if (urlVal) {
          try {
            await assertSafeUrl(urlVal)
          } catch {
            reply.status(400).send({ error: 'Invalid or blocked URL' })
            return
          }
          writes.push({ key: 'images.upload_url', value: urlVal })
        } else {
          writes.push({ key: 'images.upload_url', value: null })
        }
      }
      if (body.headers !== undefined) {
        const headersVal = String(body.headers).trim()
        if (headersVal === '') {
          writes.push({ key: 'images.upload_headers', value: null })
        } else {
          try {
            const parsed = JSON.parse(headersVal)
            if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
              throw new Error('not an object')
            }
            writes.push({ key: 'images.upload_headers', value: headersVal })
          } catch {
            reply.status(400).send({ error: 'headers must be valid JSON object' })
            return
          }
        }
      }
      if (body.fieldName !== undefined) {
        const fieldVal = String(body.fieldName).trim()
        writes.push({ key: 'images.upload_field', value: fieldVal || null })
      }
      if (body.respPath !== undefined) {
        const pathVal = String(body.respPath).trim()
        writes.push({ key: 'images.upload_resp_path', value: pathVal || null })
      }
      if (body.healthcheckUrl !== undefined) {
        const hcVal = String(body.healthcheckUrl).trim()
        if (hcVal) {
          try {
            await assertSafeUrl(hcVal)
          } catch {
            reply.status(400).send({ error: 'Invalid or blocked healthcheck URL' })
            return
          }
          writes.push({ key: 'images.healthcheck_url', value: hcVal })
        } else {
          writes.push({ key: 'images.healthcheck_url', value: null })
        }
      }

      if (writes.length > 0) {
        getDb().transaction(() => {
          for (const { key, value } of writes) {
            if (value === null) deleteSetting(key)
            else upsertSetting(key, value)
          }
        })()
      }

      // Return current state
      const enabled = getSetting('images.enabled') ?? null
      const mode = getSetting('images.storage') ?? 'local'
      const storagePath = getSetting('images.storage_path') ?? null
      const maxSizeMb = getSetting('images.max_size_mb') ?? null
      const url = getSetting('images.upload_url') ?? ''
      const headersRaw = getSetting('images.upload_headers')
      const fieldName = getSetting('images.upload_field') ?? 'image'
      const respPath = getSetting('images.upload_resp_path') ?? ''
      const healthcheckUrl = getSetting('images.healthcheck_url') ?? ''
      reply.send({
        'images.enabled': enabled,
        mode,
        url,
        headersConfigured: !!headersRaw,
        fieldName,
        respPath,
        healthcheckUrl,
        'images.storage_path': storagePath,
        'images.max_size_mb': maxSizeMb,
      })
    },
  )

  // --- Image storage test upload ---

  api.post('/api/settings/image-storage/test', async (_request, reply) => {
    const mode = getSetting('images.storage')
    if (mode !== 'remote') {
      reply.status(400).send({ error: 'Image storage mode is not set to remote' })
      return
    }

    const uploadUrl = getSetting('images.upload_url')
    const headersRaw = getSetting('images.upload_headers')
    const fieldName = getSetting('images.upload_field') ?? 'image'
    const respPath = getSetting('images.upload_resp_path')

    if (!uploadUrl || !respPath) {
      reply.status(400).send({ error: 'Remote upload settings are incomplete' })
      return
    }

    try {
      await assertSafeUrl(uploadUrl)
    } catch {
      reply.status(400).send({ error: 'Upload URL is blocked by SSRF protection' })
      return
    }

    // Generate 1x1 transparent PNG
    const png1x1 = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVQI12NgAAIABQAB' +
      'Nl7BcQAAAABJRU5ErkJggg==',
      'base64',
    )

    let headers: Record<string, string> = {}
    if (headersRaw) {
      try {
        headers = JSON.parse(headersRaw)
      } catch {
        reply.status(400).send({ error: 'Stored headers are invalid JSON' })
        return
      }
    }

    try {
      const formData = new FormData()
      formData.append(fieldName, new Blob([png1x1], { type: 'image/png' }), 'test.png')

      const res = await safeFetch(uploadUrl, {
        method: 'POST',
        headers,
        body: formData,
        signal: AbortSignal.timeout(15_000),
      })

      if (!res.ok) {
        const text = await res.text().catch(() => '')
        reply.status(400).send({ error: `Upload failed: ${res.status} ${text.slice(0, 200)}` })
        return
      }

      const json = await res.json()
      const extractedUrl = extractByDotPath(json, respPath)
      if (!extractedUrl || typeof extractedUrl !== 'string') {
        reply.status(400).send({ error: `Could not extract URL from response at path "${respPath}"` })
        return
      }

      reply.send({ success: true, url: extractedUrl })
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : 'Unknown error'
      reply.status(400).send({ error: `Test upload failed: ${message}` })
    }
  })

  // --- Image storage healthcheck ---

  api.post('/api/settings/image-storage/healthcheck', async (_request, reply) => {
    const healthcheckUrl = getSetting('images.healthcheck_url')
    if (!healthcheckUrl) {
      reply.status(400).send({ error: 'Healthcheck URL is not configured' })
      return
    }

    try {
      await assertSafeUrl(healthcheckUrl)
    } catch {
      reply.status(400).send({ error: 'Healthcheck URL is blocked by SSRF protection' })
      return
    }

    try {
      const res = await safeFetch(healthcheckUrl, {
        method: 'GET',
        signal: AbortSignal.timeout(10_000),
      })

      if (res.ok) {
        reply.send({ success: true, status: res.status })
      } else {
        reply.status(502).send({ error: `Unhealthy: ${res.status} ${res.statusText}` })
      }
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : 'Unknown error'
      reply.status(502).send({ error: `Healthcheck failed: ${message}` })
    }
  })

  // --- Retention policy ---

  function getRetentionDays(): { readDays: number; unreadDays: number } | null {
    const readDays = Number(getSetting('retention.read_days'))
    const unreadDays = Number(getSetting('retention.unread_days'))
    if (isNaN(readDays) || isNaN(unreadDays) || readDays < 1 || unreadDays < 1) return null
    return { readDays, unreadDays }
  }

  api.get('/api/settings/retention/stats', async (_request, reply) => {
    const days = getRetentionDays()
    if (!days) {
      reply.send({ readDays: 0, unreadDays: 0, readEligible: 0, unreadEligible: 0 })
      return
    }
    const stats = getRetentionStats(days.readDays, days.unreadDays)
    reply.send({ readDays: days.readDays, unreadDays: days.unreadDays, ...stats })
  })

  api.post('/api/settings/retention/purge', async (_request, reply) => {
    if (getSetting('retention.enabled') !== 'on') {
      reply.status(400).send({ error: 'Retention policy is not enabled' })
      return
    }
    const days = getRetentionDays()
    if (!days) {
      reply.send({ purged: 0 })
      return
    }
    const result = purgeExpiredArticles(days.readDays, days.unreadDays)

    // Checkpoint WAL after purge
    try {
      getDb().exec('PRAGMA wal_checkpoint(TRUNCATE)')
    } catch {
      // non-critical
    }

    reply.send(result)
  })

  // --- Provider API key management ---

  const PROVIDER_KEY_MAP: Record<string, string> = {
    anthropic: 'api_key.anthropic',
    gemini: 'api_key.gemini',
    openai: 'api_key.openai',
    vllm: 'api_key.vllm',
    'google-translate': 'api_key.google_translate',
    deepl: 'api_key.deepl',
    deepseek: 'api_key.deepseek',
    mimo: 'api_key.mimo',
  }

  function resolveProviderApiKeySetting(provider: string): string | null {
    if (isCustomProviderIdValue(provider)) {
      return getCustomProviderApiKeySettingKey(provider)
    }
    return PROVIDER_KEY_MAP[provider] || null
  }

  api.get('/api/settings/api-keys/:provider', async (request, reply) => {
    const { provider } = ProviderParams.parse(request.params)
    const settingKey = resolveProviderApiKeySetting(provider)
    if (!settingKey) {
      reply.status(400).send({ error: `Unknown provider: ${provider}` })
      return
    }
    reply.send({ configured: !!getSetting(settingKey) })
  })

  api.post('/api/settings/api-keys/:provider', { preHandler: [requireJson] }, async (request, reply) => {
    const { provider } = ProviderParams.parse(request.params)
    const settingKey = resolveProviderApiKeySetting(provider)
    if (!settingKey) {
      reply.status(400).send({ error: `Unknown provider: ${provider}` })
      return
    }
    const { apiKey } = ApiKeyBody.parse(request.body)
    if (!apiKey || apiKey.trim() === '') {
      deleteSetting(settingKey)
      reply.send({ ok: true, configured: false })
    } else {
      upsertSetting(settingKey, apiKey.trim())
      reply.send({ ok: true, configured: true })
    }
  })

  // --- Translation provider usage ---

  api.get('/api/settings/google-translate/usage', async (_request, reply) => {
    reply.send(getMonthlyUsage())
  })

  api.get('/api/settings/deepl/usage', async (_request, reply) => {
    reply.send(getDeeplMonthlyUsage())
  })

  // --- Provider model & status check helpers ---

  function fetchWithBearer(baseUrl: string, path: string, apiKey: string, timeoutMs = 10_000, stripV1 = true): Promise<Response> {
    let normalized = baseUrl.replace(/\/+$/, '')
    if (stripV1) normalized = normalized.replace(/\/v1$/i, '')
    const headers: Record<string, string> = {}
    if (apiKey) headers['Authorization'] = `Bearer ${apiKey}`
    return fetch(`${normalized}${path}`, { headers, signal: AbortSignal.timeout(timeoutMs) })
  }

  async function sendOpenAIModelList(reply: FastifyReply, doFetch: () => Promise<Response>, allowModelsArray = false): Promise<void> {
    try {
      const res = await doFetch()
      if (!res.ok) { reply.send({ models: [] }); return }
      const data = await res.json() as { data?: Array<{ id: string }>; models?: Array<{ id: string } | string> }
      const raw = allowModelsArray && !data.data?.length ? (data.models || []) : (data.data || [])
      const models = raw
        .map(item => (typeof item === 'string' ? { name: item } : { name: item.id }))
        .filter(m => !!m.name)
      reply.send({ models })
    } catch {
      reply.send({ models: [] })
    }
  }

  async function sendStatusProbe(
    reply: FastifyReply,
    doFetch: () => Promise<Response>,
    onOk?: (res: Response) => Promise<Record<string, unknown>>,
  ): Promise<void> {
    try {
      const res = await doFetch()
      if (!res.ok) { reply.send({ ok: false, error: `HTTP ${res.status}` }); return }
      if (onOk) {
        reply.send(await onOk(res))
      } else {
        const data = await res.json() as { data?: unknown[] }
        reply.send({ ok: true, model_count: data.data?.length || 0 })
      }
    } catch (err: unknown) {
      reply.send({ ok: false, error: err instanceof Error ? err.message : 'Connection failed' })
    }
  }

  // --- Ollama endpoints ---

  async function ollamaFetch(path: string): Promise<Response> {
    const { getOllamaBaseUrl, getOllamaCustomHeaders } = await import('../providers/llm/ollama.js')
    const baseUrl = getOllamaBaseUrl().replace(/\/+$/, '')
    return fetch(`${baseUrl}${path}`, { headers: getOllamaCustomHeaders(), signal: AbortSignal.timeout(5_000) })
  }

  api.get('/api/settings/ollama/models', async (_request, reply) => {
    try {
      const res = await ollamaFetch('/api/tags')
      if (!res.ok) { reply.send({ models: [] }); return }
      const data = await res.json() as { models?: Array<{ name: string; size: number; details?: { parameter_size?: string } }> }
      reply.send({
        models: (data.models || []).map(m => ({ name: m.name, size: m.size, parameter_size: m.details?.parameter_size || '' })),
      })
    } catch {
      reply.send({ models: [] })
    }
  })

  api.get('/api/settings/ollama/status', async (_request, reply) => {
    try {
      const [versionRes, tagsRes] = await Promise.all([ollamaFetch('/api/version'), ollamaFetch('/api/tags')])
      if (!versionRes.ok || !tagsRes.ok) { reply.send({ ok: false, error: `HTTP ${versionRes.status}` }); return }
      const [versionData, tagsData] = await Promise.all([
        versionRes.json() as Promise<{ version?: string }>,
        tagsRes.json() as Promise<{ models?: unknown[] }>,
      ])
      reply.send({ ok: true, version: versionData.version || 'unknown', model_count: tagsData.models?.length || 0 })
    } catch (err: unknown) {
      reply.send({ ok: false, error: err instanceof Error ? err.message : 'Connection failed' })
    }
  })

  // --- vLLM / DeepSeek / Mimo / OpenAI endpoints ---

  const vllmModelsFetch = async () => {
    const { getVllmBaseUrl, getVllmApiKey } = await import('../providers/llm/vllm.js')
    return fetchWithBearer(getVllmBaseUrl(), '/v1/models', getVllmApiKey(), 5_000, false)
  }
  const deepseekModelsFetch = async () => {
    const { getDeepSeekApiKey, getDeepSeekBaseUrl } = await import('../providers/llm/deepseek.js')
    return fetchWithBearer(getDeepSeekBaseUrl(), '/v1/models', getDeepSeekApiKey())
  }
  const mimoModelsFetch = async () => {
    const { getMimoApiKey, getMimoBaseUrl } = await import('../providers/llm/mimo.js')
    return fetchWithBearer(getMimoBaseUrl(), '/v1/models', getMimoApiKey())
  }
  const openaiModelsFetch = async () => {
    const { getOpenAIBaseUrl } = await import('../providers/llm/openai.js')
    return fetchWithBearer(getOpenAIBaseUrl(), '/v1/models', getSetting('api_key.openai') || '')
  }

  api.get('/api/settings/vllm/models', (_req, reply) => sendOpenAIModelList(reply, vllmModelsFetch))
  api.get('/api/settings/vllm/status', (_req, reply) => sendStatusProbe(reply, vllmModelsFetch))

  api.get('/api/settings/deepseek/models', (_req, reply) => sendOpenAIModelList(reply, deepseekModelsFetch))
  api.get('/api/settings/deepseek/status', async (_req, reply) => {
    const { getDeepSeekApiKey } = await import('../providers/llm/deepseek.js')
    const apiKey = getDeepSeekApiKey()
    if (!apiKey) { reply.send({ ok: false, error: 'API key not configured' }); return }
    if (!/^sk-[A-Za-z0-9_-]{10,}$/.test(apiKey)) { reply.send({ ok: false, error: 'Invalid DeepSeek API key format' }); return }
    return sendStatusProbe(reply, deepseekModelsFetch, async (res) => {
      const data = await res.json() as { data?: unknown[] }
      return Array.isArray(data.data)
        ? { ok: true, model_count: data.data.length }
        : { ok: false, error: 'Unexpected DeepSeek response format' }
    })
  })

  api.get('/api/settings/mimo/models', (_req, reply) => sendOpenAIModelList(reply, mimoModelsFetch))
  api.get('/api/settings/mimo/status', (_req, reply) => sendStatusProbe(reply, mimoModelsFetch))
  api.get('/api/settings/openai/status', (_req, reply) => sendStatusProbe(reply, openaiModelsFetch))

  // --- Custom provider registry endpoints ---

  const CustomProviderPayload = z.object({
    providerId: z.string().optional().nullable(),
    name: z.string().trim().min(1),
    baseUrl: z.string().trim().min(1),
    apiKey: z.string().optional(),
    apiFormat: z.enum(['openai', 'anthropic']).optional(),
    models: z.array(z.string().trim().min(1)).min(1),
  })
  const CustomProviderParams = z.object({ providerId: z.string() })
  const CustomModelsPreviewBody = z.object({
    baseUrl: z.string().min(1),
    providerId: z.string().optional().nullable(),
    apiKey: z.string().optional(),
    apiFormat: z.enum(['openai', 'anthropic']).optional(),
  })

  function customFetchWithConfig(baseUrl: string, apiKey: string, path: string, apiFormat: 'openai' | 'anthropic' = 'openai'): Promise<Response> {
    if (apiFormat !== 'anthropic') return fetchWithBearer(baseUrl, path, apiKey)
    const headers: Record<string, string> = { 'anthropic-version': '2023-06-01' }
    if (apiKey) headers['x-api-key'] = apiKey
    const normalizedBaseUrl = baseUrl.replace(/\/+$/, '').replace(/\/v1$/i, '')
    return fetch(`${normalizedBaseUrl}${path}`, { headers, signal: AbortSignal.timeout(10_000) })
  }

  async function customFetch(path: string): Promise<Response> {
    const { getCustomBaseUrl, getCustomProviderApiKey } = await import('../providers/llm/custom.js')
    const baseUrl = getCustomBaseUrl()
    if (!baseUrl) throw new Error('CUSTOM_BASE_URL_NOT_SET')
    return customFetchWithConfig(baseUrl, getCustomProviderApiKey(), path, 'openai')
  }

  api.get('/api/settings/custom-providers', async (_request, reply) => {
    reply.send({ providers: getAllCustomProvidersForSettings() })
  })

  api.post('/api/settings/custom-providers', { preHandler: [requireJson] }, async (request, reply) => {
    const body = parseOrBadRequest(CustomProviderPayload, request.body, reply)
    if (!body) return

    const { providerId, name, baseUrl, apiKey, apiFormat, models: rawModels } = body
    const models = normalizeCustomModels(rawModels)
    if (!models.length) { reply.status(400).send({ error: 'At least one model is required' }); return }
    try {
      await assertSafeUrl(baseUrl)
    } catch {
      reply.status(400).send({ error: 'Invalid or blocked URL' })
      return
    }

    const persisted = readStoredCustomProviders()
    const nextProviderId = providerId?.trim() || generateCustomProviderId()
    const isExisting = persisted.some(item => item.id === nextProviderId)

    if (providerId && !isCustomProviderIdValue(providerId)) {
      reply.status(400).send({ error: `Invalid providerId: ${providerId}` })
      return
    }
    if (providerId && !isExisting && nextProviderId === 'custom') {
      reply.status(400).send({ error: 'custom is reserved for legacy provider' })
      return
    }

    const resolvedApiFormat = apiFormat || 'openai'
    const entry = { id: nextProviderId, name, baseUrl, apiFormat: resolvedApiFormat, models }
    const list = isExisting
      ? persisted.map(item => (item.id === nextProviderId ? entry : item))
      : [...persisted, entry]

    persistCustomProviders(list)
    const settingKey = getCustomProviderApiKeySettingKey(nextProviderId)
    if (!settingKey) { reply.status(500).send({ error: 'Unable to resolve provider key' }); return }
    if (apiKey && apiKey.trim()) upsertSetting(settingKey, apiKey.trim())
    else if (!isExisting) deleteSetting(settingKey)

    reply.send({ provider: { ...entry }, configured: !!getSetting(settingKey) })
  })

  api.delete('/api/settings/custom-providers/:providerId', async (request, reply) => {
    const { providerId } = CustomProviderParams.parse(request.params)
    if (!isCustomProviderIdValue(providerId)) {
      reply.status(400).send({ error: `Invalid providerId: ${providerId}` })
      return
    }
    if (providerId === 'custom') {
      for (const k of ['custom.base_url', 'custom.name', 'custom.models', 'api_key.custom']) deleteSetting(k)
      reply.send({ ok: true })
      return
    }
    const persisted = readStoredCustomProviders()
    const next = persisted.filter(item => item.id !== providerId)
    if (next.length === persisted.length) {
      reply.status(404).send({ error: `Provider not found: ${providerId}` })
      return
    }
    const settingKey = getCustomProviderApiKeySettingKey(providerId)
    if (settingKey) deleteSetting(settingKey)
    persistCustomProviders(next)
    reply.send({ ok: true })
  })

  api.get('/api/settings/custom-providers/:providerId/status', async (request, reply) => {
    const { providerId } = CustomProviderParams.parse(request.params)
    if (!isCustomProviderIdValue(providerId)) {
      reply.status(400).send({ error: `Invalid providerId: ${providerId}` })
      return
    }
    if (providerId === 'custom') return sendStatusProbe(reply, () => customFetch('/v1/models'))
    const config = getCustomProviderConfig(providerId)
    if (!config) { reply.status(404).send({ error: `Provider not found: ${providerId}` }); return }
    const apiKey = getSetting(getCustomProviderApiKeySettingKey(providerId) || '') || ''
    return sendStatusProbe(reply, () => customFetchWithConfig(config.baseUrl, apiKey, '/v1/models', config.apiFormat))
  })

  api.get('/api/settings/custom/models', (_req, reply) => sendOpenAIModelList(reply, () => customFetch('/v1/models'), true))
  api.get('/api/settings/custom/status', (_req, reply) => sendStatusProbe(reply, () => customFetch('/v1/models')))

  api.post('/api/settings/custom/models/preview', { preHandler: [requireJson] }, async (request, reply) => {
    const body = parseOrBadRequest(CustomModelsPreviewBody, request.body, reply)
    if (!body) return
    const providerId = (body.providerId || '').trim()
    const fallbackApiKey = providerId ? getSetting(getCustomProviderApiKeySettingKey(providerId) || '') : ''
    const apiKey = body.apiKey || fallbackApiKey || ''
    return sendOpenAIModelList(reply, () => customFetchWithConfig(body.baseUrl, apiKey, '/v1/models', body.apiFormat || 'openai'), true)
  })

  // --- Anthropic / Gemini / Google Translate / DeepL status endpoints ---

  api.get('/api/settings/anthropic/status', async (_req, reply) => {
    const key = getSetting('api_key.anthropic')
    if (!key) { reply.send({ ok: false, error: 'API key not configured' }); return }
    if (!/^sk-ant-[A-Za-z0-9_-]{10,}$/.test(key)) { reply.send({ ok: false, error: 'Invalid Anthropic API key format' }); return }
    const baseUrl = getSetting('anthropic.base_url') || 'https://api.anthropic.com'
    return sendStatusProbe(reply, () => customFetchWithConfig(baseUrl, key, '/v1/models', 'anthropic'), async (res) => {
      const data = await res.json() as { data?: unknown[] }
      return Array.isArray(data.data)
        ? { ok: true, model_count: data.data.length }
        : { ok: false, error: 'Unexpected Anthropic response format' }
    })
  })

  api.get('/api/settings/gemini/status', async (_req, reply) => {
    const key = getSetting('api_key.gemini')
    if (!key) { reply.send({ ok: false, error: 'API key not configured' }); return }
    const baseUrl = (getSetting('gemini.base_url') || 'https://generativelanguage.googleapis.com')
      .replace(/\/+$/, '').replace(/\/v1beta$/, '').replace(/\/v1$/, '')
    const url = new URL(`${baseUrl}/v1beta/models`)
    url.searchParams.set('key', key)
    return sendStatusProbe(reply, () => fetch(url, { signal: AbortSignal.timeout(10_000) }), async (res) => {
      const data = await res.json() as { models?: unknown[] }
      return { ok: true, model_count: data.models?.length || 0 }
    })
  })

  api.get('/api/settings/google-translate/status', async (_req, reply) => {
    const key = getSetting('api_key.google_translate')
    if (!key) { reply.send({ ok: false, error: 'API key not configured' }); return }
    const url = new URL('https://translation.googleapis.com/language/translate/v2/languages')
    url.searchParams.set('key', key)
    return sendStatusProbe(reply, () => fetch(url, { signal: AbortSignal.timeout(10_000) }), async (res) => {
      const data = await res.json() as { data?: { languages?: unknown[] } }
      return { ok: true, language_count: data.data?.languages?.length || 0 }
    })
  })

  api.get('/api/settings/deepl/status', async (_req, reply) => {
    const key = getSetting('api_key.deepl')
    if (!key) { reply.send({ ok: false, error: 'API key not configured' }); return }
    const baseUrl = key.endsWith(':fx') ? 'https://api-free.deepl.com' : 'https://api.deepl.com'
    return sendStatusProbe(
      reply,
      () => fetch(`${baseUrl}/v2/usage`, { headers: { Authorization: `DeepL-Auth-Key ${key}` }, signal: AbortSignal.timeout(10_000) }),
      async () => ({ ok: true }),
    )
  })
}
