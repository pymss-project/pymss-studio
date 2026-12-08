import { normalizePluginCategory, type PluginLocales } from './presentation.ts'

type PluginViewBase = {
  id: string
  title: string
  placements: string[]
  category?: string | null
  icon?: string | null
  pluginId?: string
  revision?: string
}

/** A plugin page rendered in a sandboxed frame. */
export type PluginPageView = PluginViewBase & {
  kind?: 'page'
  entry: string
  entryPath?: string
  operation?: string | null
  permissions: string[]
  sdkVersion?: number
  requiredCapabilities?: string[]
}

/** A tool form Studio renders from the descriptions of the listed operations. */
export type PluginFormView = PluginViewBase & {
  kind: 'form'
  operations: string[]
}

export type PluginToolView = PluginPageView | PluginFormView

export function isPluginFormView(view: PluginToolView): view is PluginFormView {
  return view.kind === 'form'
}

export type PluginToolPlugin = {
  name: string
  managed: boolean
  loaded: boolean | null
  enabled?: boolean
  prepared?: boolean
  availability?: 'ready' | 'unavailable' | 'not_prepared'
  error?: string | null
  sourceSelectionRequired?: boolean
  availableBindings?: { runtime: string; version: string | null; content: string | null }[]
  toolCategory?: string | null
  toolIcon?: string | null
  locales?: PluginLocales
  operationTitles?: Record<string, string>
  contributions?: { views?: PluginToolView[] }
}

export type PluginToolEntry = {
  key: string
  routeId: string
  pluginName: string
  view: PluginToolView
  category?: string | null
  icon?: string | null
  locales?: PluginLocales
  /** Declared operation titles, the untranslated fallback for form tabs. */
  operationTitles?: Record<string, string>
  availability?: 'ready' | 'unavailable' | 'not_prepared'
  error?: string | null
  sourceSelectionRequired?: boolean
  availableBindings?: { runtime: string; version: string | null; content: string | null }[]
}

export function pluginToolRouteId(pluginName: string, viewId: string) {
  return `${pluginName}/${viewId}`
}

export function pluginToolKey(pluginName: string, viewId: string) {
  return `plugin:${pluginToolRouteId(pluginName, viewId)}`
}

export function pluginToolCategories(plugin: Pick<PluginToolPlugin, 'toolCategory' | 'contributions'>) {
  const fallback = normalizePluginCategory(plugin.toolCategory)
  const views = (plugin.contributions?.views || []).filter(view => Array.isArray(view.placements) && view.placements.includes('tool'))
  return [...new Set(views.length ? views.map(view => normalizePluginCategory(view.category) || fallback) : [fallback])]
}

export function pluginToolEntries(plugins: readonly PluginToolPlugin[]): PluginToolEntry[] {
  return plugins
    .filter(plugin => plugin.managed && (plugin.loaded || plugin.availability !== undefined) && plugin.enabled !== false)
    .flatMap(plugin => (plugin.contributions?.views || [])
      .filter(view => Array.isArray(view.placements) && view.placements.includes('tool'))
      .map(view => {
        const category = normalizePluginCategory(view.category) || normalizePluginCategory(plugin.toolCategory)
        const locales = view.id === 'tool' || isPluginFormView(view) ? plugin.locales : view.operation
          ? Object.fromEntries(Object.entries(plugin.locales || {}).map(([locale, text]) => {
            const title = text.operations?.[view.operation!]
            return [locale, title ? { title } : {}]
          })) : undefined
        return {
          key: pluginToolKey(plugin.name, view.id),
          routeId: pluginToolRouteId(plugin.name, view.id),
          pluginName: plugin.name,
          view,
          category,
          icon: view.icon || plugin.toolIcon,
          locales,
          ...(isPluginFormView(view) && plugin.operationTitles ? { operationTitles: plugin.operationTitles } : {}),
          ...(plugin.availability !== undefined ? { availability: plugin.availability, error: plugin.error,
            sourceSelectionRequired: plugin.sourceSelectionRequired, availableBindings: plugin.availableBindings } : {}),
        }
      }))
}
