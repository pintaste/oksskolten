import { useState, useEffect, useRef, useCallback } from 'react'
import useSWR from 'swr'
import { fetcher, apiPost, apiPatch } from '../../../../lib/fetcher'
import { PROVIDER_LABELS, LLM_API_PROVIDERS } from '../../../../data/aiModels'
import { Input } from '@/components/ui/input'
import { FormField } from '@/components/ui/form-field'
import { Zap, RotateCcw, EyeOff } from 'lucide-react'
import { TFunc, CollapsibleCardWrapper, IconBtn, ProviderConnectionError, getProviderStatusText, getProviderConnectionFailedLabel } from './shared'

interface ProviderCardConfig {
  savedKey: string
  deletedKey: string
  placeholder: string
  testTitleKey?: string
  alwaysShowTestButton?: boolean
  autoTestAlways?: boolean
  autoTestOnSave?: boolean
  baseUrlFirst?: boolean
  baseUrlLabelKey?: string
  baseUrlHintKey?: string
  baseUrlPlaceholderKey?: string
  helpLink?: { href: string; labelKey: string }
}

const PROVIDER_CARD_CONFIG: Record<string, ProviderCardConfig> = {
  anthropic: {
    savedKey: 'anthropic.settingsSaved',
    deletedKey: 'anthropic.apiKeyDeleted',
    placeholder: 'sk-ant-...',
    alwaysShowTestButton: true,
  },
  gemini: {
    savedKey: 'gemini.apiKeySaved',
    deletedKey: 'gemini.apiKeyDeleted',
    placeholder: 'AIza...',
  },
  openai: {
    savedKey: 'openai.apiKeySaved',
    deletedKey: 'openai.apiKeyDeleted',
    placeholder: 'sk-...',
  },
  deepseek: {
    savedKey: 'deepseek.apiKeySaved',
    deletedKey: 'deepseek.apiKeyDeleted',
    placeholder: 'sk-...',
    testTitleKey: 'deepseek.testConnection',
    alwaysShowTestButton: true,
  },
  mimo: {
    savedKey: 'mimo.apiKeySaved',
    deletedKey: 'mimo.apiKeyDeleted',
    placeholder: '...',
    testTitleKey: 'mimo.testConnection',
    alwaysShowTestButton: true,
  },
  vllm: {
    savedKey: 'vllm.baseUrlSaved',
    deletedKey: 'vllm.apiKeyDeleted',
    placeholder: '...',
    testTitleKey: 'vllm.testConnection',
    alwaysShowTestButton: true,
    autoTestAlways: true,
    autoTestOnSave: false,
    baseUrlFirst: true,
    baseUrlLabelKey: 'vllm.baseUrl',
    baseUrlHintKey: 'vllm.baseUrlDesc',
    baseUrlPlaceholderKey: 'vllm.baseUrlPlaceholder',
  },
  'google-translate': {
    savedKey: 'googleTranslate.apiKeySaved',
    deletedKey: 'googleTranslate.apiKeyDeleted',
    placeholder: 'AIza...',
    helpLink: { href: 'https://cloud.google.com/translate/docs/setup', labelKey: 'googleTranslate.getApiKey' },
  },
  deepl: {
    savedKey: 'deepl.apiKeySaved',
    deletedKey: 'deepl.apiKeyDeleted',
    placeholder: '...',
    helpLink: { href: 'https://www.deepl.com/en/account/summary', labelKey: 'deepl.getApiKey' },
  },
}

interface ApiProviderCardProps {
  provider: string
  t: TFunc
  onHideProvider?: (provider: string) => void
  isHidable?: boolean
}

export function ApiProviderCard({ provider, t, onHideProvider, isHidable }: ApiProviderCardProps) {
  const { data: keyStatus, mutate: mutateKeyStatus } = useSWR<{ configured: boolean }>(
    `/api/settings/api-keys/${provider}`,
    fetcher,
    { revalidateOnFocus: false },
  )
  const { data: prefs, mutate: mutatePrefs } = useSWR<Record<string, string | null>>(
    '/api/settings/preferences',
    fetcher,
    { revalidateOnFocus: false },
  )

  const cfg = PROVIDER_CARD_CONFIG[provider]
  const hasBaseUrl = (LLM_API_PROVIDERS as readonly string[]).includes(provider) || provider === 'vllm'
  const savedBaseUrl = prefs?.[`${provider}.base_url`] || ''
  const isConfigured = keyStatus?.configured

  const [apiKeyInput, setApiKeyInput] = useState('')
  const [baseUrlInput, setBaseUrlInput] = useState('')
  const [saving, setSaving] = useState(false)
  const [message, setMessage] = useState<{ text: string; type: 'success' | 'error' } | null>(null)
  const [testing, setTesting] = useState(false)
  const [testResult, setTestResult] = useState<{ ok: boolean; model_count?: number; error?: string } | null>(null)

  const [initialized, setInitialized] = useState(false)
  useEffect(() => {
    if (!prefs || initialized) return
    setBaseUrlInput(prefs[`${provider}.base_url`] || '')
    setInitialized(true)
  }, [prefs, initialized, provider])

  const handleTest = useCallback(async () => {
    if (testing) return
    setTesting(true)
    setTestResult(null)
    try {
      const res = await fetcher(`/api/settings/${provider}/status`) as { ok: boolean; model_count?: number; error?: string }
      setTestResult(res)
    } catch {
      setTestResult({ ok: false, error: 'Request failed' })
    } finally {
      setTesting(false)
    }
  }, [testing, provider])

  // Auto-test on first load when configured (or always for key-optional providers like vLLM)
  const autoTested = useRef(false)
  useEffect(() => {
    if (autoTested.current) return
    if (!cfg?.autoTestAlways) {
      if (isConfigured === undefined || !isConfigured) return
    }
    autoTested.current = true
    void handleTest()
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isConfigured])

  function showMessage(text: string, type: 'success' | 'error') {
    setMessage({ text, type })
    setTimeout(() => setMessage(null), 3000)
  }

  const endpoint = `/api/settings/api-keys/${provider}`
  const savedMsg = t((cfg?.savedKey ?? 'chat.apiKeySaved') as Parameters<TFunc>[0])
  const deletedMsg = t((cfg?.deletedKey ?? 'chat.apiKeyDeleted') as Parameters<TFunc>[0])
  const placeholder = cfg?.placeholder ?? 'sk-ant-...'
  const testTitle = t((cfg?.testTitleKey ?? 'ollama.testConnection') as Parameters<TFunc>[0])

  async function handleSave() {
    if (saving) return
    setSaving(true)
    try {
      const promises: Promise<unknown>[] = []
      if (apiKeyInput) {
        promises.push(apiPost(endpoint, { apiKey: apiKeyInput }))
      }
      if (hasBaseUrl && baseUrlInput !== savedBaseUrl) {
        promises.push(apiPatch('/api/settings/preferences', { [`${provider}.base_url`]: baseUrlInput || '' }))
      }
      await Promise.all(promises)
      void mutateKeyStatus()
      void mutatePrefs()
      setApiKeyInput('')
      showMessage(savedMsg, 'success')
      if (cfg?.autoTestOnSave !== false) {
        void handleTest()
      }
    } catch (err: unknown) {
      showMessage(err instanceof Error ? err.message : 'Save failed', 'error')
    } finally {
      setSaving(false)
    }
  }

  async function handleDelete() {
    if (saving) return
    setSaving(true)
    try {
      await Promise.all([
        apiPost(endpoint, { apiKey: '' }),
        hasBaseUrl ? apiPatch('/api/settings/preferences', { [`${provider}.base_url`]: '' }) : Promise.resolve(),
      ])
      void mutateKeyStatus()
      void mutatePrefs()
      setApiKeyInput('')
      setBaseUrlInput('')
      setTestResult(null)
      showMessage(deletedMsg, 'success')
    } catch (err: unknown) {
      showMessage(err instanceof Error ? err.message : 'Delete failed', 'error')
    } finally {
      setSaving(false)
    }
  }

  const hasChanges = !!apiKeyInput || (hasBaseUrl && baseUrlInput !== savedBaseUrl)
  const dotClass = hasChanges ? 'bg-error' : testResult?.ok ? 'bg-success' : testResult ? 'bg-error' : 'bg-muted'
  const statusText = getProviderStatusText(t, provider, !!isConfigured, testResult)

  const apiKeyField = (
    <FormField
      label={
        cfg?.helpLink ? (
          <span className="flex items-center w-full gap-2">
            <span className="truncate">{t('chat.apiKey')}</span>
            <a
              href={cfg.helpLink.href}
              target="_blank"
              rel="noopener noreferrer"
              className="ml-auto text-xs text-accent hover:underline"
            >
              {t(cfg.helpLink.labelKey as Parameters<TFunc>[0])}
            </a>
          </span>
        ) : t('chat.apiKey')
      }
      compact
    >
      <Input
        type="password"
        value={apiKeyInput}
        onChange={e => setApiKeyInput(e.target.value)}
        placeholder={isConfigured ? '••••••••' : placeholder}
        className="py-1.5"
      />
    </FormField>
  )

  const baseUrlField = hasBaseUrl ? (
    cfg?.baseUrlHintKey ? (
      <FormField
        label={t(cfg.baseUrlLabelKey as Parameters<TFunc>[0])}
        hint={t(cfg.baseUrlHintKey as Parameters<TFunc>[0])}
        compact
      >
        <Input
          type="text"
          value={baseUrlInput}
          onChange={e => setBaseUrlInput(e.target.value)}
          placeholder={t((cfg.baseUrlPlaceholderKey ?? 'anthropic.baseUrlPlaceholder') as Parameters<TFunc>[0])}
          className="py-1.5"
        />
      </FormField>
    ) : (
      <FormField label={<span>{t('anthropic.baseUrl')} <span className="font-normal text-muted/70">({t('anthropic.baseUrlDesc')})</span></span>} compact>
        <Input type="text" value={baseUrlInput} onChange={e => setBaseUrlInput(e.target.value)}
          placeholder={t('anthropic.baseUrlPlaceholder')} className="py-1.5" />
      </FormField>
    )
  ) : null

  return (
    <CollapsibleCardWrapper
      header={<>
        <span className={`w-2 h-2 rounded-full shrink-0 ${dotClass}`} />
        <span className="text-sm font-medium text-text">{t(PROVIDER_LABELS[provider] as Parameters<TFunc>[0])}</span>
        {statusText && <span className="text-xs text-muted truncate">{statusText}</span>}
      </>}
      actions={<>
        {(isConfigured || cfg?.alwaysShowTestButton) && (
          <IconBtn onClick={handleTest} disabled={testing}
            title={testTitle}
            className="p-1 text-muted hover:text-text transition-colors disabled:opacity-50">
            <Zap size={13} className={testing ? 'animate-pulse' : ''} />
          </IconBtn>
        )}
        {isConfigured && (
          <IconBtn onClick={handleDelete} disabled={saving}
            title={t('chat.apiKeyDelete')} className="p-1 text-muted/60 hover:text-error transition-colors disabled:opacity-50">
            <RotateCcw size={13} />
          </IconBtn>
        )}
        {isHidable && onHideProvider && (
          <IconBtn onClick={() => onHideProvider(provider)}
            title={t('integration.removeProvider')}
            className="p-1 text-muted/60 hover:text-muted transition-colors">
            <EyeOff size={13} />
          </IconBtn>
        )}
      </>}
    >
      {cfg?.baseUrlFirst ? <>{baseUrlField}{apiKeyField}</> : <>{apiKeyField}{baseUrlField}</>}

      <div className="flex items-center gap-1.5">
        {hasChanges && (
          <button type="button" onClick={handleSave} disabled={saving}
            className="px-2.5 py-1 text-xs font-medium rounded-lg bg-accent text-accent-text hover:opacity-90 transition-opacity disabled:opacity-50 select-none shrink-0">
            {saving ? '...' : t('settings.save')}
          </button>
        )}
        <ProviderConnectionError
          testResult={testResult}
          label={getProviderConnectionFailedLabel(t, provider)}
          as="span"
        />
      </div>

      {message && (
        <p className={`text-xs ${message.type === 'error' ? 'text-error' : 'text-accent'}`}>{message.text}</p>
      )}
    </CollapsibleCardWrapper>
  )
}
