/**
 * Strict JSON parser for received signed objects.
 *
 * JSON.parse silently keeps the LAST of duplicate keys, so two parsers can see two different
 * objects in the same bytes. Receivers of signed objects parse with this function instead:
 *  - duplicate object keys are rejected;
 *  - the "__proto__" key is rejected (prototype pollution and canonicalisation ambiguity);
 *  - numbers must be safe integers (the canonical form allows nothing else);
 *  - nesting depth and total size are limited.
 * Everything else follows RFC 8259.
 */
import { WrCryptoError } from './bytes.js'

export interface StrictJsonLimits {
  maxBytes?: number
  maxDepth?: number
}

export function parseStrictJson(text: string, limits: StrictJsonLimits = {}): unknown {
  const maxBytes = limits.maxBytes ?? 64 * 1024 * 1024
  const maxDepth = limits.maxDepth ?? 64
  if (typeof text !== 'string') throw new WrCryptoError('JSON', 'input must be a string')
  if (text.length > maxBytes) throw new WrCryptoError('JSON', 'input too large')
  let i = 0
  const fail = (msg: string): never => {
    throw new WrCryptoError('JSON', `${msg} at offset ${i}`)
  }
  const ws = () => {
    while (i < text.length) {
      const c = text.charCodeAt(i)
      if (c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0d) i++
      else break
    }
  }
  const parseString = (): string => {
    if (text[i] !== '"') fail('expected string')
    const start = i
    i++
    while (i < text.length) {
      const c = text.charCodeAt(i)
      if (c === 0x22) {
        i++
        try {
          return JSON.parse(text.slice(start, i)) as string
        } catch {
          return fail('invalid string')
        }
      }
      if (c === 0x5c) {
        i += 2
        continue
      }
      if (c < 0x20) fail('control character in string')
      i++
    }
    return fail('unterminated string')
  }
  const parseNumber = (): number => {
    const m = /^-?(0|[1-9][0-9]*)(\.[0-9]+)?([eE][+-]?[0-9]+)?/.exec(text.slice(i, i + 400))
    if (!m) return fail('invalid number')
    i += m[0].length
    if (m[2] !== undefined || m[3] !== undefined) fail('only integers are allowed')
    const n = Number(m[0])
    if (!Number.isSafeInteger(n)) fail('integer outside the safe range')
    return n
  }
  const parseValue = (depth: number): unknown => {
    if (depth > maxDepth) fail('nesting too deep')
    ws()
    const c = text[i]
    if (c === '{') {
      i++
      const obj: Record<string, unknown> = Object.create(null)
      const seen = new Set<string>()
      ws()
      if (text[i] === '}') {
        i++
        return Object.assign({}, obj)
      }
      for (;;) {
        ws()
        const key = parseString()
        if (key === '__proto__') fail('"__proto__" key is not allowed')
        if (seen.has(key)) fail(`duplicate key "${key.slice(0, 40)}"`)
        seen.add(key)
        ws()
        if (text[i] !== ':') fail('expected ":"')
        i++
        obj[key] = parseValue(depth + 1)
        ws()
        if (text[i] === ',') {
          i++
          continue
        }
        if (text[i] === '}') {
          i++
          break
        }
        fail('expected "," or "}"')
      }
      return Object.assign({}, obj)
    }
    if (c === '[') {
      i++
      const arr: unknown[] = []
      ws()
      if (text[i] === ']') {
        i++
        return arr
      }
      for (;;) {
        arr.push(parseValue(depth + 1))
        ws()
        if (text[i] === ',') {
          i++
          continue
        }
        if (text[i] === ']') {
          i++
          break
        }
        fail('expected "," or "]"')
      }
      return arr
    }
    if (c === '"') return parseString()
    if (c === '-' || (c >= '0' && c <= '9')) return parseNumber()
    if (text.startsWith('true', i)) {
      i += 4
      return true
    }
    if (text.startsWith('false', i)) {
      i += 5
      return false
    }
    if (text.startsWith('null', i)) {
      i += 4
      return null
    }
    return fail('unexpected character')
  }
  const value = parseValue(0)
  ws()
  if (i !== text.length) fail('trailing data')
  return value
}
