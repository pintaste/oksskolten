import { TEST_ATTRIBUTES } from './selectors.js'

const partialRegexCache = new Map<string, RegExp>()
const PARTIAL_REGEX_CACHE_MAX = 64

function getCachedPartialRegex(patterns: string[]): RegExp {
  const key = patterns.join('|')
  let re = partialRegexCache.get(key)
  if (!re) {
    re = new RegExp(key, 'i')
    if (partialRegexCache.size >= PARTIAL_REGEX_CACHE_MAX) partialRegexCache.clear()
    partialRegexCache.set(key, re)
  }
  return re
}

interface AttrRule {
  attr: string
  op: 'exists' | '=' | '^=' | '$=' | '*='
  val: string
  ci: boolean
}

interface ComplexEntry {
  selector: string
  reqTag?: string
  reqAttr?: string
}

interface CompiledExactPlan {
  tags: Set<string>
  ids: Set<string>
  classes: Set<string>
  attrRulesByAttr: Map<string, AttrRule[]>
  complex: ComplexEntry[]
}

const exactPlanCache = new Map<string, CompiledExactPlan>()
const EXACT_PLAN_CACHE_MAX = 64

const RE_TAG = /^[a-z][a-z0-9-]*$/i
const RE_ID = /^#([a-zA-Z0-9_-]+)$/
const RE_CLASS = /^\.([a-zA-Z0-9_-]+)$/
const RE_ATTR = /^\[([a-zA-Z0-9_-]+)(?:(=|\^=|\$=|\*=)"([^"]*)"(\s+[iI])?)?\]$/
const RE_LEADING_TAG = /^([a-z][a-z0-9-]*)(?:[.#:\[\s>+~]|$)/i
const RE_LEADING_ATTR = /^\[([a-zA-Z0-9_-]+)/

function compileExactPlan(selectors: string[]): CompiledExactPlan {
  const key = selectors.join('\0')
  const cached = exactPlanCache.get(key)
  if (cached) return cached

  const plan: CompiledExactPlan = {
    tags: new Set(),
    ids: new Set(),
    classes: new Set(),
    attrRulesByAttr: new Map(),
    complex: [],
  }

  for (const raw of selectors) {
    const sel = raw.trim()
    if (!sel) continue
    if (RE_TAG.test(sel)) {
      plan.tags.add(sel.toLowerCase())
      continue
    }
    const idMatch = RE_ID.exec(sel)
    if (idMatch) {
      plan.ids.add(idMatch[1])
      continue
    }
    const clsMatch = RE_CLASS.exec(sel)
    if (clsMatch) {
      plan.classes.add(clsMatch[1])
      continue
    }
    const attrMatch = RE_ATTR.exec(sel)
    if (attrMatch) {
      const attr = attrMatch[1].toLowerCase()
      const op = (attrMatch[2] as AttrRule['op'] | undefined) ?? 'exists'
      const ci = Boolean(attrMatch[4])
      const val = ci ? (attrMatch[3] ?? '').toLowerCase() : (attrMatch[3] ?? '')
      let list = plan.attrRulesByAttr.get(attr)
      if (!list) {
        list = []
        plan.attrRulesByAttr.set(attr, list)
      }
      list.push({ attr, op, val, ci })
      continue
    }

    // Complex selector: extract conservative prefilter requirement (never false negative)
    const entry: ComplexEntry = { selector: sel }
    if (!sel.includes(',')) {
      const leadTag = RE_LEADING_TAG.exec(sel)
      if (leadTag) {
        entry.reqTag = leadTag[1].toLowerCase()
      } else if (sel.startsWith('.')) {
        entry.reqAttr = 'class'
      } else if (sel.startsWith('#')) {
        entry.reqAttr = 'id'
      } else {
        const leadAttr = RE_LEADING_ATTR.exec(sel)
        if (leadAttr) entry.reqAttr = leadAttr[1].toLowerCase()
      }
    }
    plan.complex.push(entry)
  }

  if (exactPlanCache.size >= EXACT_PLAN_CACHE_MAX) exactPlanCache.clear()
  exactPlanCache.set(key, plan)
  return plan
}

function matchesAttrRule(rawVal: string, rule: AttrRule): boolean {
  if (rule.op === 'exists') return true
  if (rule.val.length === 0 && rule.op !== '=') return false
  const v = rule.ci ? rawVal.toLowerCase() : rawVal
  switch (rule.op) {
    case '=': return v === rule.val
    case '^=': return v.startsWith(rule.val)
    case '$=': return v.endsWith(rule.val)
    case '*=': return v.includes(rule.val)
  }
}

export interface RemovalOptions {
  exactSelectors: string[]
  /** Partial-match patterns (substring match against TEST_ATTRIBUTES). Omit to skip. */
  partialSelectors?: string[]
  /** Attributes to check for partial patterns. Defaults to TEST_ATTRIBUTES. */
  testAttributes?: string[]
}

/**
 * Remove elements from a Document by CSS selectors and/or partial attribute patterns.
 * Mutates the document in place.
 *
 * Ported from defuddle's `Defuddle.removeBySelector()` (defuddle.ts L426-512).
 * Differences:
 *   - Pure function (no class instance)
 *   - No protectedElement — pre-clean uses safe selectors only;
 *     post-clean operates on Readability output where protection is unnecessary.
 *   - Selector list is injected via options for testability.
 */
export function removeBySelectors(doc: Document, options: RemovalOptions): void {
  const elementsToRemove = new Set<Element>()
  const hasExact = options.exactSelectors.length > 0
  const hasPartial = Boolean(options.partialSelectors && options.partialSelectors.length > 0)
  if (!hasExact && !hasPartial) return

  const plan = hasExact ? compileExactPlan(options.exactSelectors) : null
  const testAttrs = hasPartial ? (options.testAttributes ?? TEST_ATTRIBUTES) : null
  const testAttrSet = testAttrs ? new Set(testAttrs.map(a => a.toLowerCase())) : null
  const partialRegex = hasPartial ? getCachedPartialRegex(options.partialSelectors!) : null

  const needSimpleCheck = Boolean(
    plan && (plan.tags.size > 0 || plan.ids.size > 0 || plan.classes.size > 0 || plan.attrRulesByAttr.size > 0),
  )
  const hasComplex = Boolean(plan && plan.complex.length > 0)

  const presentTags = hasComplex ? new Set<string>() : null
  const presentAttrs = hasComplex ? new Set<string>() : null

  // Single O(N) DOM traversal evaluates all simple exact selectors + partial attribute patterns
  // without invoking JSDOM's nwsapi querySelectorAll engine.
  const root = doc.documentElement
  if (root && (needSimpleCheck || hasPartial || hasComplex)) {
    const stack: Element[] = [root]
    while (stack.length > 0) {
      const el = stack.pop()!
      for (let child = el.lastElementChild; child !== null; child = child.previousElementSibling) {
        stack.push(child)
      }

      const tag = el.tagName.toLowerCase()
      if (presentTags) presentTags.add(tag)

      let matched = false
      if (plan && el.parentNode) {
        if (plan.tags.has(tag)) {
          matched = true
        }
      }

      const attrs = el.attributes
      const attrLen = attrs.length
      if (attrLen > 0 && (!matched || presentAttrs)) {
        let partialParts: string[] | null = null
        for (let i = 0; i < attrLen; i++) {
          const attr = attrs[i]
          const name = attr.name.toLowerCase()
          if (presentAttrs) presentAttrs.add(name)
          if (matched) continue

          const val = attr.value
          if (plan && el.parentNode) {
            if (name === 'id' && plan.ids.size > 0 && plan.ids.has(val)) {
              matched = true
              continue
            }
            if (name === 'class' && plan.classes.size > 0 && val.length > 0) {
              const tokens = val.trim().split(/\s+/)
              for (let t = 0; t < tokens.length; t++) {
                if (plan.classes.has(tokens[t])) {
                  matched = true
                  break
                }
              }
              if (matched) continue
            }
            const rules = plan.attrRulesByAttr.get(name)
            if (rules) {
              for (let r = 0; r < rules.length; r++) {
                if (matchesAttrRule(val, rules[r])) {
                  matched = true
                  break
                }
              }
              if (matched) continue
            }
          }

          if (testAttrSet && testAttrSet.has(name) && val.length > 0) {
            if (!partialParts) partialParts = []
            partialParts.push(val)
          }
        }

        if (!matched && partialParts && partialRegex && el.parentNode) {
          const combined = partialParts.join(' ')
          if (combined.trim() && partialRegex.test(combined)) {
            matched = true
          }
        }
      }

      if (matched && el.parentNode) {
        elementsToRemove.add(el)
      }
    }
  }

  // Evaluate only the remaining complex selectors whose conservative prefilter passes
  if (plan && plan.complex.length > 0) {
    const activeComplex: string[] = []
    for (const entry of plan.complex) {
      if (entry.reqTag && presentTags && !presentTags.has(entry.reqTag)) continue
      if (entry.reqAttr && presentAttrs && !presentAttrs.has(entry.reqAttr)) continue
      activeComplex.push(entry.selector)
    }
    if (activeComplex.length > 0) {
      const joined = activeComplex.join(',')
      try {
        doc.querySelectorAll(joined).forEach(el => {
          if (el?.parentNode) elementsToRemove.add(el)
        })
      } catch {
        for (const sel of activeComplex) {
          try {
            doc.querySelectorAll(sel).forEach(el => {
              if (el?.parentNode) elementsToRemove.add(el)
            })
          } catch {
            // Skip invalid selector silently — already validated at load time
          }
        }
      }
    }
  }

  // Batch removal
  elementsToRemove.forEach(el => {
    try {
      el.remove()
    } catch {
      // Element may have already been removed as a descendant of another removed element
    }
  })
}
