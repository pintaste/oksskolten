import { Input } from '@/components/ui/input'
import type { TranslateFn } from '../../../lib/i18n'

const MAX_TOKENS_LIMIT = 200000

interface MaxTokensInputProps {
  value: string
  defaultMaxTokens?: number
  onChange: (value: string) => void
  t: TranslateFn
}

export function MaxTokensInput({ value, defaultMaxTokens, onChange, t }: MaxTokensInputProps) {
  const handleChange = (raw: string) => {
    // Digits only; strip leading zeros so '0' clears back to the default.
    // Clamp to the server-side limit so the debounced PATCH never gets a 400.
    const digits = raw.replace(/\D/g, '').replace(/^0+/, '')
    onChange(digits ? String(Math.min(Number(digits), MAX_TOKENS_LIMIT)) : '')
  }

  return (
    <div className="flex items-center justify-between gap-3">
      <div className="min-w-0">
        <span className="block text-[11px] font-semibold uppercase tracking-[0.04em] text-muted select-none">
          {t('integration.maxTokens')}
        </span>
        <span className="block text-[11px] text-muted/70 select-none">
          {t('integration.maxTokensDesc')}
        </span>
      </div>
      <Input
        type="text"
        inputMode="numeric"
        value={value}
        onChange={e => handleChange(e.target.value)}
        placeholder={defaultMaxTokens !== undefined ? String(defaultMaxTokens) : undefined}
        className="h-7 w-24 text-right text-xs shrink-0"
        aria-label={t('integration.maxTokens')}
      />
    </div>
  )
}
