import { computed, defineComponent, h, watchEffect } from 'vue'
import { createPinia } from 'pinia'
import {
  NConfigProvider,
  NDialogProvider,
  NMessageProvider,
  NNotificationProvider,
  darkTheme,
  enUS,
  zhCN,
} from 'naive-ui'
import { setup, type Preview } from '@storybook/vue3-vite'
import i18n, { setLocale, type SupportedLocale } from '../src/i18n'
import {
  applyTheme,
  getThemeOverrides,
  normalizeThemeAccent,
  normalizeThemeMode,
  type ThemeAccent,
} from '../src/utils/theme'
import { useSettingsStore } from '../src/stores/settings'
import { storyRouter } from '../src/stories/support/studioHarness'
import { installDefaultMockHandlers } from '../src/stories/support/defaultMockHandlers'
import { installWindowTauriInternals, setMockLocale } from '../src/stories/support/tauriMockController'
import '../src/styles/global.scss'
import './preview.css'

installDefaultMockHandlers()
installWindowTauriInternals(true)

setup((app) => {
  app.use(createPinia())
  app.use(storyRouter)
  app.use(i18n)
})

const StudioStoryHost = defineComponent({
  name: 'StudioStoryHost',
  props: {
    mode: { type: String, required: true },
    accent: { type: String, required: true },
    locale: { type: String, required: true },
    animations: { type: String, required: true },
    studioLayout: { type: String, default: 'padded' },
  },
  setup(props, { slots }) {
    const settings = useSettingsStore()
    const resolvedMode = computed(() => normalizeThemeMode(props.mode, 'dark'))
    const resolvedAccent = computed<ThemeAccent>(() => normalizeThemeAccent(props.accent, 'blue'))
    const resolvedLocale = computed<SupportedLocale>(() => (props.locale === 'en' ? 'en' : 'zh-CN'))
    const animationsOn = computed(() => props.animations !== 'off')
    const isDark = computed(() => resolvedMode.value === 'dark')

    watchEffect(() => {
      applyTheme(resolvedMode.value, resolvedAccent.value)
      setLocale(resolvedLocale.value)
      setMockLocale(resolvedLocale.value)
      settings.themeMode = resolvedMode.value
      settings.themeAccent = resolvedAccent.value
      settings.locale = resolvedLocale.value
      settings.animationsEnabled = animationsOn.value
    })

    const themeOverrides = computed(() => getThemeOverrides(resolvedMode.value, resolvedAccent.value))
    const componentLocale = computed(() => ({
      ...(resolvedLocale.value === 'zh-CN' ? zhCN : enUS),
      Close: { label: String(i18n.global.t('common.close')) },
    }))

    return () =>
      h(
        NConfigProvider,
        {
          theme: isDark.value ? darkTheme : null,
          themeOverrides: themeOverrides.value,
          locale: componentLocale.value,
        },
        {
          default: () =>
            h(NNotificationProvider, null, {
              default: () => [
                h('div', { id: 'sb-message-target' }),
                h(
                  NMessageProvider,
                  { to: '#sb-message-target' },
                  {
                    default: () =>
                      h(NDialogProvider, null, {
                        default: () =>
                          h(
                            'div',
                            {
                              class: [
                                'sb-studio-canvas',
                                `sb-studio-canvas--${props.studioLayout}`,
                                { 'no-animations': !animationsOn.value },
                              ],
                            },
                            slots.default ? slots.default() : [],
                          ),
                      }),
                  },
                ),
              ],
            }),
        },
      )
  },
})

const preview: Preview = {
  globalTypes: {
    theme: {
      name: 'Theme',
      description: 'Color scheme',
      toolbar: {
        title: 'Theme',
        icon: 'mirror',
        items: [
          { value: 'dark', title: 'Dark' },
          { value: 'light', title: 'Light' },
        ],
        dynamicTitle: true,
      },
    },
    accent: {
      name: 'Accent',
      description: 'Studio accent palette',
      toolbar: {
        title: 'Accent',
        icon: 'paintbrush',
        items: [
          { value: 'blue', title: 'Blue' },
          { value: 'pink', title: 'Pink' },
          { value: 'sky', title: 'Sky' },
          { value: 'teal', title: 'Teal' },
        ],
        dynamicTitle: true,
      },
    },
    locale: {
      name: 'Locale',
      description: 'Interface language',
      toolbar: {
        title: 'Locale',
        icon: 'globe',
        items: [
          { value: 'zh-CN', title: '简体中文' },
          { value: 'en', title: 'English' },
        ],
        dynamicTitle: true,
      },
    },
    animations: {
      name: 'Motion',
      description: 'Studio UI animations',
      toolbar: {
        title: 'Motion',
        icon: 'play',
        items: [
          { value: 'on', title: 'Motion On' },
          { value: 'off', title: 'Reduced Motion' },
        ],
        dynamicTitle: true,
      },
    },
  },
  initialGlobals: {
    theme: 'dark',
    accent: 'blue',
    locale: 'zh-CN',
    animations: 'on',
  },
  parameters: {
    layout: 'fullscreen',
    backgrounds: { disable: true },
    viewport: {
      options: {
        desktop1440: { name: 'Studio 1440×900', styles: { width: '1440px', height: '900px' } },
        desktop1280: { name: 'Studio 1280×800', styles: { width: '1280px', height: '800px' } },
        compact960: { name: 'Compact 960×720', styles: { width: '960px', height: '720px' } },
        narrow640: { name: 'Narrow 640×680', styles: { width: '640px', height: '680px' } },
        tooSmall700: { name: 'Viewport Recovery 700×500', styles: { width: '700px', height: '500px' } },
      },
    },
  },
  decorators: [
    (story, context) => {
      const StoryComponent = story()
      const studioLayout = String(context.parameters?.studioLayout || 'padded')
      return defineComponent({
        name: 'StudioStoryDecorator',
        setup() {
          return () =>
            h(
              StudioStoryHost,
              {
                mode: String(context.globals.theme || 'dark'),
                accent: String(context.globals.accent || 'blue'),
                locale: String(context.globals.locale || 'zh-CN'),
                animations: String(context.globals.animations || 'on'),
                studioLayout,
              },
              {
                default: () => h(StoryComponent),
              },
            )
        },
      })
    },
  ],
}

export default preview
