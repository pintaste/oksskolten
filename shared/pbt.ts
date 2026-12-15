/**
 * Deterministic, zero-dependency property-based testing (PBT) harness with
 * Mulberry32 PRNG and shrinking for reproducible counterexample minimization.
 */

export interface Rng {
  next(): number // [0, 1)
  int(min: number, max: number): number
  bool(): boolean
  pick<T>(items: readonly T[]): T
}

export function createRng(seed: number): Rng {
  let state = seed >>> 0
  const next = (): number => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = Math.imul(state ^ (state >>> 15), 1 | state)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
  return {
    next,
    int(min: number, max: number): number {
      return min + Math.floor(next() * (max - min + 1))
    },
    bool(): boolean {
      return next() < 0.5
    },
    pick<T>(items: readonly T[]): T {
      return items[Math.floor(next() * items.length)]
    },
  }
}

export interface Arbitrary<T> {
  generate(rng: Rng): T
  shrink?(value: T): T[]
}

export const arbInt = (min: number, max: number): Arbitrary<number> => ({
  generate: (rng) => rng.int(min, max),
  shrink(v) {
    const out: number[] = []
    if (v !== 0 && 0 >= min && 0 <= max) out.push(0)
    if (v > min) out.push(Math.max(min, Math.trunc((v + min) / 2)), v - 1)
    if (v < max && v < 0) out.push(Math.min(max, Math.trunc(v / 2)), v + 1)
    return [...new Set(out)].filter((x) => x !== v)
  },
})

export const arbBool = (): Arbitrary<boolean> => ({
  generate: (rng) => rng.bool(),
  shrink: (v) => (v ? [false] : []),
})

export const arbOneOf = <T>(items: readonly T[]): Arbitrary<T> => ({
  generate: (rng) => rng.pick(items),
  shrink: (v) => (items[0] !== undefined && v !== items[0] ? [items[0]] : []),
})

export const arbString = (
  alphabet: string,
  minLen = 0,
  maxLen = 24,
): Arbitrary<string> => ({
  generate(rng) {
    const len = rng.int(minLen, maxLen)
    let s = ''
    for (let i = 0; i < len; i++) s += alphabet[rng.int(0, alphabet.length - 1)]
    return s
  },
  shrink(v) {
    if (v.length <= minLen) return []
    const out: string[] = []
    if (minLen === 0) out.push('')
    const half = Math.max(minLen, Math.floor(v.length / 2))
    if (half < v.length) out.push(v.slice(0, half), v.slice(v.length - half))
    out.push(v.slice(0, -1))
    return [...new Set(out)].filter((x) => x !== v)
  },
})

export const arbArray = <T>(
  elem: Arbitrary<T>,
  minLen = 0,
  maxLen = 12,
): Arbitrary<T[]> => ({
  generate(rng) {
    const len = rng.int(minLen, maxLen)
    const arr: T[] = []
    for (let i = 0; i < len; i++) arr.push(elem.generate(rng))
    return arr
  },
  shrink(arr) {
    if (arr.length <= minLen) return []
    const out: T[][] = []
    if (minLen === 0) out.push([])
    const half = Math.max(minLen, Math.floor(arr.length / 2))
    if (half < arr.length) out.push(arr.slice(0, half))
    out.push(arr.slice(0, -1))
    return out
  },
})

export const arbRecord = <T extends Record<string, unknown>>(
  shape: { [K in keyof T]: Arbitrary<T[K]> },
): Arbitrary<T> => ({
  generate(rng) {
    const out = {} as T
    for (const key of Object.keys(shape) as Array<keyof T>) {
      out[key] = shape[key].generate(rng)
    }
    return out
  },
  shrink(val) {
    const out: T[] = []
    for (const key of Object.keys(shape) as Array<keyof T>) {
      const s = shape[key].shrink?.(val[key]) ?? []
      for (const candidate of s.slice(0, 2)) {
        out.push({ ...val, [key]: candidate })
      }
    }
    return out
  },
})

export interface PropertyOptions {
  numRuns?: number
  seed?: number
  maxShrinks?: number
}

export function forAll<T>(
  arb: Arbitrary<T>,
  predicate: (value: T) => void | boolean,
  opts: PropertyOptions = {},
): void {
  const numRuns = opts.numRuns ?? 100
  const seed = opts.seed ?? 0x51a7f00d
  const maxShrinks = opts.maxShrinks ?? 40
  const rng = createRng(seed)

  const check = (val: T): unknown => {
    try {
      const res = predicate(val)
      if (res === false) return new Error('Property returned false')
      return null
    } catch (err) {
      return err
    }
  }

  for (let i = 0; i < numRuns; i++) {
    let failing = arb.generate(rng)
    let failure = check(failing)
    if (failure !== null) {
      let shrinks = 0
      while (shrinks < maxShrinks && arb.shrink) {
        const candidates = arb.shrink(failing)
        let improved = false
        for (const cand of candidates) {
          const candErr = check(cand)
          if (candErr !== null) {
            failing = cand
            failure = candErr
            shrinks++
            improved = true
            break
          }
        }
        if (!improved) break
      }
      const msg = failure instanceof Error ? failure.message : String(failure)
      throw new Error(
        `Property failed after ${i + 1} run(s) (seed=${seed}, shrinks=${shrinks}).\n` +
        `Counterexample: ${JSON.stringify(failing)}\n` +
        `Error: ${msg}`,
      )
    }
  }
}

export async function forAllAsync<T>(
  arb: Arbitrary<T>,
  predicate: (value: T) => Promise<void | boolean>,
  opts: PropertyOptions = {},
): Promise<void> {
  const numRuns = opts.numRuns ?? 60
  const seed = opts.seed ?? 0x51a7f00d
  const maxShrinks = opts.maxShrinks ?? 20
  const rng = createRng(seed)

  const check = async (val: T): Promise<unknown> => {
    try {
      const res = await predicate(val)
      if (res === false) return new Error('Property returned false')
      return null
    } catch (err) {
      return err
    }
  }

  for (let i = 0; i < numRuns; i++) {
    let failing = arb.generate(rng)
    let failure = await check(failing)
    if (failure !== null) {
      let shrinks = 0
      while (shrinks < maxShrinks && arb.shrink) {
        const candidates = arb.shrink(failing)
        let improved = false
        for (const cand of candidates) {
          const candErr = await check(cand)
          if (candErr !== null) {
            failing = cand
            failure = candErr
            shrinks++
            improved = true
            break
          }
        }
        if (!improved) break
      }
      const msg = failure instanceof Error ? failure.message : String(failure)
      throw new Error(
        `Async property failed after ${i + 1} run(s) (seed=${seed}, shrinks=${shrinks}).\n` +
        `Counterexample: ${JSON.stringify(failing)}\n` +
        `Error: ${msg}`,
      )
    }
  }
}
