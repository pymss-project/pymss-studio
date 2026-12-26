export const pluginCategories = ['convert', 'analyze', 'recognize', 'edit'] as const
export type PluginCategory = typeof pluginCategories[number]
export type PluginFieldText = { title?: string; description?: string; options?: Record<string, string> }
export type PluginOperationFields = {
  params?: Record<string, PluginFieldText>
  inputs?: Record<string, PluginFieldText>
  outputs?: Record<string, PluginFieldText>
}
export type PluginLocale = {
  title?: string
  description?: string
  tags?: string[]
  operations?: Record<string, string>
  fields?: Record<string, PluginOperationFields>
}
export type PluginLocales = Record<string, PluginLocale>

/** Source installs use the submitted path or repository URL as their task name. */
export function pluginLogName(value: string): string {
  let path = value.trim()
  if (/^[a-z][\w+.-]*:\/\//i.test(path)) {
    const [repository, subpath] = path.split('#', 2)
    path = (subpath || repository.replace(/^[^:]+:\/\/[^/]*/, '')).split('?')[0]
  }
  return path.split(/[\\/]/).filter(Boolean).at(-1) || ''
}

export function pluginLogLabels(tasks: readonly { name: string; id?: string }[]) {
  const names = tasks.map(task => pluginLogName(task.name))
  const counts = new Map<string, number>()
  for (const name of names) counts.set(name, (counts.get(name) || 0) + 1)
  return names.map((name, index) => {
    const id = tasks[index].id
    return id && name && counts.get(name)! > 1 ? `${name} · #${id.slice(-6)}` : name
  })
}

export function normalizePluginCategory(value: unknown): PluginCategory | null {
  return pluginCategories.includes(value as PluginCategory) ? value as PluginCategory : null
}

function localeCandidates(locales: PluginLocales | undefined, locale: string): [PluginLocale, PluginLocale] {
  const entries = Object.entries(locales || {})
  const language = locale.toLowerCase().split('-')[0]
  const fallback = entries.find(([key]) => key.toLowerCase() === 'en')?.[1] || {}
  const selected = entries.find(([key]) => key.toLowerCase() === locale.toLowerCase())?.[1]
    || entries.find(([key]) => key.toLowerCase() === language)?.[1]
    || entries.find(([key]) => key.toLowerCase().split('-')[0] === language)?.[1]
    || fallback
  return [selected, fallback]
}

export function pluginLocale(locales: PluginLocales | undefined, locale: string): PluginLocale {
  const [selected, fallback] = localeCandidates(locales, locale)
  return { ...fallback, ...selected, operations: { ...fallback.operations, ...selected.operations } }
}

/** Field text of one operation; each field falls back to English independently. */
export function pluginFieldLocale(locales: PluginLocales | undefined, locale: string, operation: string): PluginOperationFields {
  const [selected, fallback] = localeCandidates(locales, locale).map(item => item.fields?.[operation] || {})
  const merge = (preferred: Record<string, PluginFieldText> = {}, base: Record<string, PluginFieldText> = {}) =>
    Object.fromEntries([...new Set([...Object.keys(base), ...Object.keys(preferred)])].map(name => [name, {
      ...base[name], ...preferred[name], options: { ...base[name]?.options, ...preferred[name]?.options },
    }]))
  return {
    params: merge(selected.params, fallback.params),
    inputs: merge(selected.inputs, fallback.inputs),
    outputs: merge(selected.outputs, fallback.outputs),
  }
}

export function pluginSearchText(plugin: { name: string; description?: string; tags?: string[]; locales?: PluginLocales }) {
  return [plugin.name, plugin.description, ...(plugin.tags || []),
    ...Object.values(plugin.locales || {}).flatMap(value => [value.title, value.description, ...(value.tags || []), ...Object.values(value.operations || {})])]
    .filter(Boolean).join(' ').toLowerCase()
}

export function pluginViewTitle(plugin: { locales?: PluginLocales }, view: { id: string; kind?: string; title: string; operation?: string | null }, locale: string) {
  const text = pluginLocale(plugin.locales, locale)
  const primary = view.id === 'tool' || view.kind === 'form'
  return (primary ? text.title : view.operation ? text.operations?.[view.operation] : undefined) || view.title || view.id
}
