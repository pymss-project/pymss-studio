export const RESULT_DETAIL_PAGE_SIZE = 25

type SearchGroup = {
  id: string
  model: string
  output: string
  items: {
    input: string
    output: string
    outputs: { stem: string; path: string }[]
  }[]
}

export function getFileName(path: string) {
  return path.split(/[/\\]/).pop() || path
}

export function resultDetailPage(index: number) {
  return Math.floor(index / RESULT_DETAIL_PAGE_SIZE) + 1
}

export function clampResultDetailPage(page: number, count: number) {
  return Math.max(1, Math.min(page, Math.ceil(count / RESULT_DETAIL_PAGE_SIZE)))
}

export function resultDetailItems<T>(items: T[], page: number) {
  const start = (page - 1) * RESULT_DETAIL_PAGE_SIZE
  return items.slice(start, start + RESULT_DETAIL_PAGE_SIZE)
}

// Keep the original field order for phrases spanning multiple fields or files.
function* searchFields(group: SearchGroup): Generator<[string, number | null]> {
  yield [group.id, null]
  yield [group.model, null]
  yield [group.output, null]
  for (const [index, item] of group.items.entries()) yield [getFileName(item.input), index]
  for (const [index, item] of group.items.entries()) yield [item.output, index]
  for (const key of ['stem', 'path'] as const) {
    for (const [index, item] of group.items.entries()) {
      for (const output of item.outputs) yield [output[key], index]
    }
  }
}

/** A group match has no file index. A missing match returns -1, as in findIndex. */
export function firstResultMatch(group: SearchGroup, keyword: string) {
  if (!keyword) return null
  if (!keyword.includes(' ')) {
    const matches = (value: string) => value.toLowerCase().includes(keyword)
    if (matches(group.id) || matches(group.model) || matches(group.output)) return null
    return group.items.findIndex(item => matches(getFileName(item.input)) || matches(item.output)
      || item.outputs.some(output => matches(output.stem) || matches(output.path)))
  }

  const fields = Array.from(searchFields(group))
  let offset = fields.map(([value]) => value).join(' ').toLowerCase().indexOf(keyword)
  if (offset < 0) return -1
  for (const [value, index] of fields) {
    offset -= value.toLowerCase().length + 1
    if (offset < 0) return index
  }
  return -1
}
