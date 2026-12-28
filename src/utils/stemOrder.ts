export function parseModelInstruments(value?: unknown) {
  const seen = new Set<string>()
  const rawItems = Array.isArray(value)
    ? value
    : (() => {
        const text = String(value || '').trim()
        if (!text) return []
        if (text.startsWith('[')) {
          try {
            const parsed = JSON.parse(text)
            if (Array.isArray(parsed)) return parsed
          } catch {
            // Fall through to delimiter parsing for Python-style list strings.
          }
        }
        return text.split(/[,，;；/|\n]+/)
      })()
  return rawItems
    .map(item => String(item || '').trim().replace(/^[\s"'[\](){}]+|[\s"'[\](){}]+$/g, ''))
    .filter((item) => {
      if (!item) return false
      const key = item.toLowerCase()
      if (seen.has(key)) return false
      seen.add(key)
      return true
    })
}

export function normalizeStemOrder(order: string[], stems: string[]) {
  const byKey = new Map(stems.map(stem => [stem.toLowerCase(), stem]))
  const used = new Set<string>()
  const next: string[] = []
  order.forEach((stem) => {
    const key = stem.toLowerCase()
    const resolved = byKey.get(key)
    if (!resolved || used.has(key)) return
    used.add(key)
    next.push(resolved)
  })
  stems.forEach((stem) => {
    const key = stem.toLowerCase()
    if (!used.has(key)) next.push(stem)
  })
  return next
}

export function buildOutputNaming(template: string, stemOrder: string[]) {
  const trimmed = template.trim()
  return { enabled: Boolean(trimmed), template: trimmed || '%index%_%filename%_%stem%', stemOrder }
}

export function sortStemOutputsByOrder<T extends { stem: string }>(
  outputs: readonly T[],
  configuredOrder: readonly string[],
) {
  const ranks = new Map<string, number>()
  configuredOrder.forEach((stem, index) => {
    const key = stem.trim().toLowerCase()
    if (key && !ranks.has(key)) ranks.set(key, index)
  })
  if (!ranks.size) return [...outputs]

  return outputs
    .map((output, index) => ({ output, index }))
    .sort((left, right) => {
      const leftRank = ranks.get(left.output.stem.trim().toLowerCase())
      const rightRank = ranks.get(right.output.stem.trim().toLowerCase())
      if (leftRank !== undefined && rightRank !== undefined) return leftRank - rightRank
      if (leftRank !== undefined) return -1
      if (rightRank !== undefined) return 1
      return left.index - right.index
    })
    .map(({ output }) => output)
}
