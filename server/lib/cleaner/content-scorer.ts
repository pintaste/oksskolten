/**
 * Content scoring module — CJK-aware text analysis for non-content block removal.
 *
 * Ported from defuddle's ContentScorer (scoring.ts) with key changes:
 *   - All text measurement uses character count (not word count) for CJK support
 *   - Thresholds calibrated for character-based measurement
 *   - Exported as pure functions (no static class)
 */

// ---------------------------------------------------------------------------
// Block elements to evaluate for scoring
// ---------------------------------------------------------------------------
const BLOCK_ELEMENTS = [
  'div', 'section', 'article', 'main', 'aside',
  'blockquote', 'details', 'figure', 'figcaption',
  'ul', 'ol', 'dl', 'table',
]

import { NAVIGATION_INDICATORS } from './boilerplate-text.js'

// ---------------------------------------------------------------------------
// Non-content class/id patterns — signal navigation/chrome, not article body
// ---------------------------------------------------------------------------
const NON_CONTENT_PATTERNS = [
  'nav', 'menu', 'sidebar', 'footer', 'header',
  'breadcrumb', 'pagination', 'pager',
  'share', 'social', 'tweet', 'facebook',
  'comment', 'disqus', 'respond',
  'related', 'recommend', 'popular', 'trending',
  'newsletter', 'subscribe', 'signup',
  'widget', 'ad-', 'advert', 'sponsor',
  'banner', 'promo', 'cta',
  'meta', 'byline', 'author-bio',
  'tag-list', 'category', 'taxonomy',
]

// ---------------------------------------------------------------------------
// Content indicator patterns — signal this IS article content
// ---------------------------------------------------------------------------
const CONTENT_INDICATORS = [
  'article', 'content', 'post', 'entry', 'story',
  'text', 'body', 'main', 'primary',
  'image', 'figure', 'photo', 'gallery',
]

// ---------------------------------------------------------------------------
// Thresholds (character-based, calibrated for CJK + English)
// ---------------------------------------------------------------------------

/** Thresholds for isLikelyContent — protects blocks from being scored/removed */
const CONTENT_THRESHOLDS = {
  /** 140 chars + 2+ paragraphs → definitely content */
  minTextWithParagraphs: 140,
  /** 400 chars alone → definitely content */
  minTextAlone: 400,
  /** 80 chars + 1 paragraph → likely content */
  minTextWithOneParagraph: 80,
}

/** Min text length to bother scoring (below this, skip — too short to judge) */
const MIN_TEXT_FOR_SCORING = 20

/** Link text ratio above which a block gets a heavy penalty */
const HIGH_LINK_DENSITY = 0.5

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

export interface ScoringConfig {
  blockElements?: string[]
  navigationIndicators?: string[]
  nonContentPatterns?: string[]
  contentIndicators?: string[]
  thresholdOffset?: number
}

export interface ContentBlock {
  el: Element
  score: number
  pRatio: number
}

/**
 * Return the character count of text after collapsing whitespace.
 * Language-independent measurement.
 */
export function measureTextLength(text: string): number {
  return text.replace(/\s+/g, ' ').trim().length
}

function countDescendantTag(root: Element, lowerTag: string, stopAt: number): number {
  let count = 0
  const stack: Element[] = []
  for (let child = root.lastElementChild; child !== null; child = child.previousElementSibling) {
    stack.push(child)
  }
  while (stack.length > 0) {
    const el = stack.pop()!
    if (el.tagName.toLowerCase() === lowerTag) {
      count++
      if (count >= stopAt) return count
    }
    for (let child = el.lastElementChild; child !== null; child = child.previousElementSibling) {
      stack.push(child)
    }
  }
  return count
}

/**
 * Calculate link density as ratio of link-text chars to total chars.
 * Language-independent — works equally well for CJK and Latin.
 */
export function calculateLinkDensity(element: Element): number {
  const totalLen = measureTextLength(element.textContent || '')
  if (totalLen === 0) return 0

  let linkTextLen = 0
  const stack: Element[] = []
  for (let child = element.lastElementChild; child !== null; child = child.previousElementSibling) {
    stack.push(child)
  }
  while (stack.length > 0) {
    const el = stack.pop()!
    if (el.tagName.toLowerCase() === 'a') {
      linkTextLen += measureTextLength(el.textContent || '')
    }
    for (let child = el.lastElementChild; child !== null; child = child.previousElementSibling) {
      stack.push(child)
    }
  }

  return linkTextLen / totalLen
}

/**
 * Determine if an element is likely real article content and should be protected.
 * Based on defuddle's ContentScorer.isLikelyContent, adapted for character counts.
 */
export function isLikelyContent(element: Element, indicators?: string[]): boolean {
  const ci = indicators ?? CONTENT_INDICATORS

  // Check role attribute
  const role = (element.getAttribute('role') || '').toLowerCase()
  if (role === 'article' || role === 'main' || role === 'contentinfo') return true

  // Check class/id for content indicators
  const className = (typeof element.className === 'string' ? element.className : '').toLowerCase()
  const id = (element.id || '').toLowerCase()
  for (const pattern of ci) {
    if (className.includes(pattern) || id.includes(pattern)) return true
  }

  // Check text volume + paragraph count (short-circuit before DOM scan)
  const textLen = measureTextLength(element.textContent || '')
  if (textLen < CONTENT_THRESHOLDS.minTextWithOneParagraph) return false
  if (textLen >= CONTENT_THRESHOLDS.minTextAlone) return true

  const paragraphs = countDescendantTag(element, 'p', 2)
  if (textLen >= CONTENT_THRESHOLDS.minTextWithParagraphs && paragraphs >= 2) return true
  if (paragraphs >= 1) return true

  return false
}

/**
 * Score a non-content block. Negative score = likely non-content.
 * Based on defuddle's ContentScorer.scoreNonContentBlock, adapted for character counts.
 */
export function scoreNonContentBlock(
  element: Element,
  navIndicators?: string[],
  ncPatterns?: string[],
): number {
  let score = 0
  const text = (element.textContent || '').toLowerCase()
  const textLen = measureTextLength(text)

  if (textLen < MIN_TEXT_FOR_SCORING) return 0 // Too short to judge

  // Navigation indicator text matches: heavy penalty
  const indicators = navIndicators ?? NAVIGATION_INDICATORS
  for (const indicator of indicators) {
    if (text.includes(indicator.toLowerCase())) {
      score -= 10
    }
  }

  // High link density: penalty
  const linkDensity = calculateLinkDensity(element)
  if (linkDensity > HIGH_LINK_DENSITY) {
    score -= 15
  }

  // Class/ID pattern matches: penalty
  const className = (typeof element.className === 'string' ? element.className : '').toLowerCase()
  const id = (element.id || '').toLowerCase()
  const patterns = ncPatterns ?? NON_CONTENT_PATTERNS
  for (const pattern of patterns) {
    if (className.includes(pattern) || id.includes(pattern)) {
      score -= 8
    }
  }

  return score
}

/**
 * Score and remove non-content block elements from a document.
 * Ported from defuddle's ContentScorer.scoreAndRemove().
 * Used in post-clean phase on Readability-extracted content.
 */
export function scoreAndRemoveNonContent(doc: Document, config?: ScoringConfig): void {
  const blockTags = config?.blockElements ?? BLOCK_ELEMENTS
  const blockTagSet = new Set(blockTags.map(t => t.toLowerCase()))
  const thresholdOffset = config?.thresholdOffset ?? 0
  // Positive offset → harder to remove (score must be more negative)
  const threshold = 0 - thresholdOffset // e.g. offset=20 → only remove if score < -20

  const elements: Element[] = []
  const root = doc.documentElement
  if (root) {
    const stack: Element[] = [root]
    while (stack.length > 0) {
      const el = stack.pop()!
      if (blockTagSet.has(el.tagName.toLowerCase())) elements.push(el)
      for (let child = el.lastElementChild; child !== null; child = child.previousElementSibling) {
        stack.push(child)
      }
    }
  }
  const elementsToRemove = new Set<Element>()

  for (const element of elements) {
    // Skip if already marked for removal (ancestor was removed)
    if (elementsToRemove.has(element)) continue

    // Skip if ancestor is already queued for removal (O(depth) parent walk)
    let ancestorQueued = false
    for (let p = element.parentElement; p !== null; p = p.parentElement) {
      if (elementsToRemove.has(p)) {
        ancestorQueued = true
        break
      }
    }
    if (ancestorQueued) continue

    // Protect content-rich elements
    if (isLikelyContent(element, config?.contentIndicators)) continue

    const score = scoreNonContentBlock(
      element,
      config?.navigationIndicators,
      config?.nonContentPatterns,
    )

    if (score < threshold) {
      elementsToRemove.add(element)
    }
  }

  elementsToRemove.forEach(el => {
    try {
      el.remove()
    } catch {
      // Already removed as descendant
    }
  })
}

/**
 * Enhanced version of findDensestContentBlock.
 * Uses measureTextLength for language-independent measurement,
 * adds class/id content indicator bonuses and nav indicator penalties.
 * Used to validate/supplement Readability results.
 */
const CANDIDATE_TAGS = new Set(['div', 'section', 'article', 'main', 'td'])

export function findBestContentBlock(doc: Document, config?: ScoringConfig): ContentBlock | null {
  const root = doc.body
  if (!root) return null

  const ci = config?.contentIndicators ?? CONTENT_INDICATORS
  const navIndicators = (config?.navigationIndicators ?? NAVIGATION_INDICATORS).map(s => s.toLowerCase())

  let best: ContentBlock | null = null

  // Single bottom-up DFS computes descendant <p> text length without O(D*N) querySelectorAll('p')
  function walk(el: Element): number {
    let pTextLen = 0
    for (let child = el.firstElementChild; child !== null; child = child.nextElementSibling) {
      const childTag = child.tagName.toLowerCase()
      const childPLen = walk(child)
      if (childTag === 'p') {
        pTextLen += measureTextLength(child.textContent || '')
      } else {
        pTextLen += childPLen
      }
    }

    const tag = el.tagName.toLowerCase()
    if (CANDIDATE_TAGS.has(tag) && pTextLen >= 1000) {
      const rawText = el.textContent || ''
      const totalLen = measureTextLength(rawText)
      if (totalLen > 0) {
        const pRatio = pTextLen / totalLen
        const linkDensity = calculateLinkDensity(el)
        if (linkDensity <= 0.4) {
          let score = pTextLen * pRatio * (1 - linkDensity)

          const className = (typeof el.className === 'string' ? el.className : '').toLowerCase()
          const id = (el.id || '').toLowerCase()
          for (const pattern of ci) {
            if (className.includes(pattern) || id.includes(pattern)) {
              score *= 1.2
            }
          }

          const text = rawText.toLowerCase()
          let navCount = 0
          for (const indicator of navIndicators) {
            if (text.includes(indicator)) navCount++
          }
          if (navCount > 2) {
            score *= 0.5
          }

          if (!best || score > best.score) {
            best = { el, score, pRatio }
          }
        }
      }
    }

    return pTextLen
  }

  walk(root)
  return best
}
