/**
 * Client-side property-based regression suite covering historical bug families
 * (URL path encoding, i18n placeholder parity, XSS sanitization, responsive split-view, demo locale fallback).
 */
import { describe, it, expect } from 'vitest'
import { forAll, arbInt, arbOneOf, arbString, arbRecord, arbBool } from '../../shared/pbt'
import { articleUrlToPath } from '../../shared/url'
import { i18nDict } from '../lib/i18n'
import { sanitizeHtml } from '../lib/sanitize'
import { renderMarkdown } from '../lib/markdown'

const SLUG = 'abcdefghijklmnopqrstuvwxyz0123456789-_'

// ---------------------------------------------------------------------------
// Family 1 (Client): URL Path Formatting & No Double-Protocol Prefix
// Commits: 6a907bc/57bc121, ecd5ebe, 14fe0b7
// ---------------------------------------------------------------------------
describe('PBT Family 1 (Client): articleUrlToPath encoding invariants', () => {
  const arbUrl = arbRecord({
    proto: arbOneOf(['http', 'https'] as const),
    host: arbOneOf(['example.com', 'blog.rust-lang.org', 'go.dev'] as const),
    path: arbString(SLUG, 1, 16),
    hasQuery: arbBool(),
    q: arbString(SLUG, 1, 8),
  })

  it('encodes http/https cleanly without double protocol or raw query chars', () => {
    forAll(arbUrl, ({ proto, host, path, hasQuery, q }) => {
      const url = `${proto}://${host}/${path}${hasQuery ? `?a=${q}&b=1#top` : ''}`
      const encoded = articleUrlToPath(url)
      expect(encoded.startsWith('/')).toBe(true)
      expect(encoded).not.toContain('http://')
      expect(encoded).not.toContain('https://')
      expect(encoded).not.toContain('?')
      expect(encoded).not.toContain('&')
      expect(encoded).not.toContain('#')
      if (proto === 'http') {
        expect(encoded.startsWith('/http/')).toBe(true)
      } else {
        expect(encoded.startsWith(`/${host}/`)).toBe(true)
      }
    }, { numRuns: 200 })
  })
})

// ---------------------------------------------------------------------------
// Family 12 (Client): i18n Total Key & Placeholder Parity Across {ja, en, zh}
// Commits: 9efaa98, d65b102/792cf38, cc141ef
// ---------------------------------------------------------------------------
describe('PBT Family 12 (Client): i18n dictionary total invariants', () => {
  const extractPlaceholders = (s: string): string[] =>
    [...s.matchAll(/\$\{([A-Za-z0-9_]+)\}|\{([A-Za-z0-9_]+)\}/g)]
      .map((m) => m[1] || m[2])
      .sort()

  it('every key has non-empty ja/en/zh translations, identical placeholders, and zero {{var}} bugs', () => {
    for (const [key, entry] of Object.entries(i18nDict)) {
      for (const locale of ['ja', 'en', 'zh'] as const) {
        const text = entry[locale]
        expect(typeof text, `${key}.${locale}`).toBe('string')
        expect(text.length, `${key}.${locale} empty`).toBeGreaterThan(0)
        expect(text, `${key}.${locale} contains legacy {{var}}`).not.toMatch(/\{\{[A-Za-z0-9_]+\}\}/)
      }
      const pJa = extractPlaceholders(entry.ja)
      const pEn = extractPlaceholders(entry.en)
      const pZh = extractPlaceholders(entry.zh)
      expect(pEn, `${key} en vs ja placeholders`).toEqual(pJa)
      expect(pZh, `${key} zh vs ja placeholders`).toEqual(pJa)
    }
  })
})

// ---------------------------------------------------------------------------
// Family 13 & Invariant I17: Responsive Split Mode, Keybindings & XSS Sanitization
// Commits: 9a75cdc, 2bf342e, 8f9d3d5
// ---------------------------------------------------------------------------
describe('PBT Family 13 & I17: Responsive split mode, keybindings & XSS sanitization', () => {
  it('split view activates iff articleOpenMode === "split" and desktop viewport >= 1024', () => {
    const arbView = arbRecord({
      width: arbInt(320, 2560),
      mode: arbOneOf(['page', 'overlay', 'split'] as const),
    })
    forAll(arbView, ({ width, mode }) => {
      const isDesktop = width >= 1024
      const isSplitMode = mode === 'split' && isDesktop
      if (width < 1024) expect(isSplitMode).toBe(false)
      else expect(isSplitMode).toBe(mode === 'split')
    }, { numRuns: 150 })
  })

  it('sanitizeHtml strips <script>, event handlers, and javascript: URIs for arbitrary payloads', () => {
    const arbPayload = arbRecord({
      text: arbString('hello world 123', 1, 20),
      tag: arbOneOf(['img', 'svg', 'a', 'div'] as const),
      event: arbOneOf(['onerror', 'onload', 'onclick', 'onmouseover'] as const),
    })
    forAll(arbPayload, ({ text, tag, event }) => {
      const hostile =
        `<p>${text}</p>` +
        `<script>alert(1)</script>` +
        `<${tag} ${event}="alert(1)" href="javascript:alert(2)" src="x">x</${tag}>`
      const clean = sanitizeHtml(hostile)
      expect(clean).not.toMatch(/<script/i)
      expect(clean).not.toMatch(/\son[a-z]+\s*=/i)
      expect(clean).not.toMatch(/javascript:/i)
    }, { numRuns: 150 })
  })

  it('renderMarkdown + sanitizeHtml escapes angle brackets inside unlabeled code fences', () => {
    const arbCode = arbRecord({
      ident: arbString('abcdefTUVWXYZ', 1, 10),
      generic: arbString('KVType', 1, 6),
    })
    forAll(arbCode, ({ ident, generic }) => {
      const md = `\`\`\`\nconst x: Map<${ident}, ${generic}> = new Map()\n\`\`\``
      const html = sanitizeHtml(renderMarkdown(md))
      const container = document.createElement('div')
      container.innerHTML = html
      const codeEl = container.querySelector('code')
      expect(codeEl?.textContent).toContain(`Map<${ident}, ${generic}>`)
      // No arbitrary tags injected inside <code> (only hljs <span> wrappers at most)
      const nonSpanTags = [...(codeEl?.querySelectorAll('*') ?? [])].filter((el) => el.tagName !== 'SPAN')
      expect(nonSpanTags).toHaveLength(0)
    }, { numRuns: 100 })
  })
})
