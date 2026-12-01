import type { Meta, StoryObj } from '@storybook/vue3-vite'
import EditorView from '@/views/EditorView.vue'
import { createStudioHarness, findByText, waitForElement } from '../support/studioHarness'
import { createStoryEditorSession } from '../support/fixtures'

const meta: Meta = {
  title: 'Pages/Editor',
  parameters: {
    studioLayout: 'fullscreen',
  },
}

export default meta
type Story = StoryObj

export const StudioWorkspaceDefault: Story = {
  render: () =>
    createStudioHarness(EditorView, {
      route: '/editor?projectId=edit_story_main',
      mock: {
        windowLabel: 'editor-story-1',
        overrides: {
          load_editor_project: () => createStoryEditorSession({ id: 'edit_story_main', withPlugins: true }),
        },
      },
      shell: 'standalone-editor',
    }),
}

export const AllPanelsExpandedMixerAndInspector: Story = {
  render: () =>
    createStudioHarness(EditorView, {
      route: '/editor?projectId=edit_story_main',
      mock: {
        windowLabel: 'editor-story-2',
        appStores: {
          'editor-ui': {
            assetCollapsed: false,
            mixerCollapsed: false,
            inspectorCollapsed: false,
            mixerPanelHeight: 280,
          },
        },
        overrides: {
          load_editor_project: () => createStoryEditorSession({ id: 'edit_story_main', withPlugins: true }),
        },
      },
      shell: 'standalone-editor',
    }),
}

export const CleanTracksWithoutPlugins: Story = {
  render: () =>
    createStudioHarness(EditorView, {
      route: '/editor?projectId=edit_story_clean',
      mock: {
        windowLabel: 'editor-story-clean',
        overrides: {
          load_editor_project: () => createStoryEditorSession({ id: 'edit_story_clean', withPlugins: false }),
        },
      },
      shell: 'standalone-editor',
    }),
}

export const MissingAssetsOfflineBanner: Story = {
  render: () =>
    createStudioHarness(EditorView, {
      route: '/editor?projectId=edit_story_missing',
      mock: {
        windowLabel: 'editor-story-missing',
        overrides: {
          load_editor_project: () => createStoryEditorSession({ id: 'edit_story_missing', withMissingAsset: true }),
        },
      },
      shell: 'standalone-editor',
    }),
}

export const RazorToolAndSnapOff: Story = {
  render: StudioWorkspaceDefault.render,
  play: async () => {
    const razorBtn = await waitForElement<HTMLButtonElement>('[aria-keyshortcuts="C"]')
    razorBtn?.click()
    await new Promise(r => setTimeout(r, 120))
    const snapBtn = document.querySelector<HTMLButtonElement>('[aria-keyshortcuts="S"]')
    snapBtn?.click()
  },
}

export const NoProjectSelectedEmptyState: Story = {
  render: () =>
    createStudioHarness(EditorView, {
      route: '/editor',
      mock: { windowLabel: 'editor-empty' },
      shell: 'standalone-editor',
    }),
}

export const ProjectNotFoundState: Story = {
  render: () =>
    createStudioHarness(EditorView, {
      route: '/editor?projectId=nonexistent_id',
      mock: {
        windowLabel: 'editor-missing',
        overrides: {
          load_editor_project: () => Promise.reject(new Error('Project file not found')),
        },
      },
      shell: 'standalone-editor',
    }),
}

export const TriggeredExportDialog: Story = {
  render: StudioWorkspaceDefault.render,
  play: async () => {
    const exportBtn = await waitForElement<HTMLButtonElement>('.transport-export')
    exportBtn?.click()
  },
}

export const TriggeredShortcutsDialog: Story = {
  render: StudioWorkspaceDefault.render,
  play: async () => {
    const btn = await waitForElement<HTMLButtonElement>('[aria-keyshortcuts="?"]')
    btn?.click()
  },
}

export const TriggeredPluginManagerWindow: Story = {
  render: AllPanelsExpandedMixerAndInspector.render,
  play: async () => {
    const libBtn = await waitForElement(() => findByText(document, 'button', ['插件库', 'Plugin library', '插件管理', '管理插件', 'Add insert', '添加插件']))
    libBtn?.click()
  },
}
