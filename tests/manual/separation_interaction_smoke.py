"""Exercise the separation page against a running Vite server, without a real worker."""
import argparse

from playwright.sync_api import expect, sync_playwright


def prepare_page(page, base_url):
    page.add_init_script("""localStorage.setItem('pymss-studio:app-settings', JSON.stringify({
        startupOnboardingSeen: true, beginnerGuideInvitationSeen: true,
        beginnerGuideProgress: {status: 'skipped'}, locale: 'zh-CN', animationsEnabled: false,
        themeMode: 'light', themeAccent: 'teal'
    }))""")
    page.goto(base_url + '/', wait_until='networkidle')
    page.evaluate("""async () => {
      const { useTaskStore } = await import('/src/stores/task.ts')
      const { useModelStore } = await import('/src/stores/model.ts')
      const { useWorkflowStore } = await import('/src/stores/workflow.ts')
      const task = window.task = useTaskStore()
      const model = useModelStore()
      window.workflows = useWorkflowStore()
      task.separateTemporaryOutputDir = /^win/i.test(navigator.platform) ? 'C:/out' : '/tmp/out'
      task.modelListViewMode = 'list'
      model.models = [1, 2].map(i => ({
        name: `mel_roformer_separation_instrumental_mix_studio_long_model_name_v${i}.ckpt`,
        downloaded: true, supported: true, aliases: [], modelType: 'mel_band_roformer',
        configInstruments: ['Vocals', 'Bass', 'Drums', 'Other', 'Piano', 'Instrumental', 'Guitar', 'Noise'],
        defaultInferenceParamsResolved: true,
      }))
      model.selectedInfo = model.models[0]
      model.selectedModel = model.models[0].name
      model.modelsLoaded = true
      task.addInputFiles(Array.from({length: 28}, (_, i) => `C:/single/${i}.wav`))
      const files = Array.from({length: 2000}, (_, i) => `C:/takes/${i}.${i >= 1998 ? 'mkv' : 'wav'}`)
      window.probes = 0
      window.submissions = 0
      window.__TAURI_INTERNALS__ = {
        metadata: {currentWindow: {label: 'main'}},
        async invoke(command) {
          if (command === 'scan_media_paths') return {
            files, warnings: [], sources: [{
              kind: 'directory', path: 'C:/takes', fileIndices: files.map((_, i) => i),
              warningIndices: [], skippedDuplicateDir: false, skippedDuplicates: 0,
            }],
          }
          if (command === 'get_audio_metadata') {
            probes++
            if (probes > 1) await new Promise(resolve => { window.finishRetry = resolve })
            return {
              audioTrackSelectionSupported: true,
              audioTrackErrorsByPath: probes < 3 ? { [files[1998]]: 'Unreadable media' } : {},
              audioTracksByPath: { [files[1999]]: [
                {index: 1, title: 'Main', language: 'en', channels: 2},
                {index: 2, title: 'Dub', language: 'zh', channels: 2},
              ] },
            }
          }
          if (command === 'start_separation' || command === 'start_workflow_inference') submissions++
          return true
        },
      }
      await task.addPaths(['C:/takes'])
    }""")


def check_cancel_targets(page):
    page.evaluate("""async () => {
      const { createDemoRuntime } = await import('/src/features/onboarding/demoRuntime.ts')
      const demo = createDemoRuntime({
        locale: 'zh-CN', themeMode: 'light', themeAccent: 'teal', platform: 'win32', progress: {},
      })
      window.cancelCalls = []
      task.cancelTasks = async ids => {
        cancelCalls.push(ids)
        return {cancelled: ids.length}
      }
      window.makeTask = (id, index) => ({
        ...demo.task, id, jobId: id[0], input: `${id}.wav`, status: 'separating',
        outputs: [], files: [], createdAt: Date.now() - 5000 + index * 1000, updatedAt: Date.now(),
      })
    }""")
    title = page.locator('.stage-view--running .stage-hero__title')
    dialog = page.locator('.n-dialog')
    for ids, finished, expected in [
        (['A', 'B'], ['B'], []),
        (['B1', 'B2'], ['B1', 'B2'], []),
        (['B1', 'B2'], ['B1'], [['B2']]),
    ]:
        page.evaluate('ids => { cancelCalls.length = 0; task.tasks = ids.map(makeTask) }', ids)
        expect(title).to_contain_text('B.wav' if 'A' in ids else '正在分离 1/2')
        page.locator('.stage-view--running .stage-actions__primary').click()
        expect(dialog).to_be_visible()
        page.evaluate("""finished => {
          task.tasks = task.tasks.map(item => finished.includes(item.id) ? {...item, status: 'done'} : item)
        }""", finished)
        if 'A' in ids:
            expect(title).to_contain_text('A.wav')
        elif expected:
            page.evaluate("task.tasks.push(makeTask('B3', 2))")
            expect(title).to_contain_text('正在分离 2/3')
        else:
            expect(title).to_have_count(0)
        dialog.get_by_role('button', name='取消任务', exact=True).click()
        expect(dialog).to_be_hidden()
        calls = page.evaluate('cancelCalls')
        assert calls == expected, (ids, finished, calls)


def check_recovery(page):
    go = page.locator('.launch-bar__go')
    page.wait_for_function('task.blockingInputPaths.length === 1')
    page.evaluate("task.inputTrackSelection['C:/takes/1999.mkv'] = []")
    expect(go).to_contain_text('处理异常（2）')
    go.click()
    retry = page.locator('.file-error button')
    for _ in range(2):
        expect(retry).to_be_focused()
        expect(retry).to_be_in_viewport()
        retry.press('Enter')
        expect(page.locator('.file-loading')).to_be_focused()
        page.evaluate('finishRetry()')
    picker = page.locator('.audio-track-picker__toggle')
    expect(picker).to_be_focused()
    picker.click()
    page.locator('.audio-track-picker .n-checkbox').first.click()
    expect(go).to_have_attribute('data-action', 'start')
    expect(page.locator('.folder-file')).to_have_count(25)
    expect(picker).to_be_focused()
    expect(picker).to_be_in_viewport()
    assert page.evaluate("task.inputTrackSelection['C:/takes/1999.mkv']") == [1]
    assert page.evaluate('submissions') == 0


def check_folder_tools(page):
    tools = page.locator('.folder-tools')
    toggle = page.locator('.folder-search')
    search = tools.get_by_role('textbox', name='搜索文件或路径')
    file_filter = tools.get_by_role('combobox', name='筛选文件')
    pager = tools.get_by_role('textbox', name='文件夹内容分页')
    members = page.locator('.folder-file')
    expect(toggle).to_have_attribute('aria-expanded', 'false')
    expect(search).to_have_count(0)
    expect(pager).to_have_value('80')
    assert tools.evaluate('el => el.scrollWidth <= el.clientWidth && el.offsetHeight <= 44')
    pager.fill('2')
    pager.press('Enter')
    expect(members.first).to_have_attribute('data-path', 'C:/takes/25.wav')
    toggle.click()
    expect(search).to_be_focused()
    expect(pager).to_have_value('2')
    assert tools.evaluate('el => el.scrollWidth <= el.clientWidth && el.offsetHeight <= 44')
    search.fill('1999.mkv')
    expect(members).to_have_count(1)
    expect(page.locator('.input-source--open .folder-counts')).to_contain_text('匹配 1 / 2000')
    expect(pager).to_have_count(0)
    search.press('Escape')
    expect(search).to_have_count(0)
    expect(toggle).to_be_focused()
    expect(pager).to_have_value('1')
    file_filter.click()
    page.get_by_role('option', name='多音轨', exact=True).click()
    expect(members).to_have_count(1)
    expect(members).to_have_attribute('data-path', 'C:/takes/1999.mkv')
    expect(search).to_have_count(0)
    toggle.click()
    search.fill('missing')
    expect(members).to_have_count(0)
    toggle.click()
    expect(members).to_have_count(1)
    expect(file_filter).to_contain_text('多音轨')
    file_filter.click()
    page.get_by_role('option', name='全部文件', exact=True).click()
    expect(members).to_have_count(25)
    assert page.evaluate('task.inputFiles.length') == 2028


def check_visual_hierarchy(page):
    # Measure the rendered foreground and fill, including any theme overrides.
    ratio = page.locator('.launch-bar__go').evaluate(r"""button => {
      function luminance(color) {
        const [r, g, b] = color.match(/\d+/g).map(channel => Number(channel) / 255)
          .map(c => c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4)
        return 0.2126 * r + 0.7152 * g + 0.0722 * b
      }
      const text = luminance(getComputedStyle(button.querySelector('.n-button__content')).color)
      const fill = luminance(getComputedStyle(button).backgroundColor)
      return (Math.max(text, fill) + 0.05) / (Math.min(text, fill) + 0.05)
    }""")
    assert ratio >= 4.5, f'Launch button contrast {ratio:.2f}:1'

    selected = page.locator('.target-list--models [aria-selected="true"]')
    normal = page.locator('.target-list--models [aria-selected="false"]')
    outline = selected.evaluate('row => getComputedStyle(row).boxShadow')
    toggles = page.locator('.view-toggle__button')
    for view, toggle in [('card', toggles.last), ('list', toggles.first)]:
        toggle.click()
        expect(page.locator(f'.target-list--{view}')).to_be_visible()
        expect(selected).to_have_css('box-shadow', outline)
        expect(normal).not_to_have_css('box-shadow', outline)
        expect(selected.locator('.target-row__name')).to_have_css('font-weight', '600')
        expect(normal.locator('.target-row__name')).to_have_css('font-weight', '500')


def check_model_cards(page):
    page.evaluate("""async () => {
      const model = (await import('/src/stores/model.ts')).useModelStore()
      const base = model.models[0]
      model.models = Array.from({ length: 14 }, (_, i) => ({
        ...base, name: i ? `studio_${String(i).padStart(2, '0')}.ckpt` : base.name,
        category: 'vocals', categoryCn: '人声-伴奏双向分离',
        targetStem: i === 2 ? Array.from({length: 53}, (_, n) => `track${n}`).join('/') : 'Vocals/Instrumental',
      }))
      model.selectModel = async item => { model.selectedModel = item.name; model.selectedInfo = item }
      task.modelListSortMode = 'name-asc'
      task.modelListPageSize = 12
      task.modelListViewMode = 'card'
      task.ensembleModels = []
    }""")
    cards = page.locator('.target-list--card [role=option]')
    expect(cards).to_have_count(12)
    first = cards.first
    expect(first.locator('.target-row__name')).to_have_text('mel_roformer_separation_instrumental_mix_studio_long_model_name_v1')
    expect(first.locator('.target-row__desc')).to_have_text('Mel-Band RoFormer')
    assert '.ckpt' in first.get_attribute('title') and 'Vocals/Instrumental' in first.get_attribute('title')
    assert cards.evaluate_all('rows => rows.every(row => row.offsetHeight === 72)')
    before = cards.nth(2).bounding_box()['y']
    first.press('ArrowDown')
    expect(cards.nth(2)).to_be_focused()
    expect(page.locator('.n-popover')).to_contain_text('53 条音轨')
    assert 'track52' in cards.nth(2).get_attribute('title')
    expect(first).to_have_attribute('aria-selected', 'true')
    page.keyboard.press('ArrowRight')
    expect(cards.nth(3)).to_be_focused()
    page.keyboard.press('ArrowUp')
    expect(cards.nth(1)).to_be_focused()
    expect(page.locator('.n-popover')).to_contain_text('studio_01.ckpt')
    page.keyboard.press('Escape')
    expect(page.locator('.n-popover')).to_have_count(0)
    page.keyboard.press('Enter')
    expect(cards.nth(1)).to_have_attribute('aria-selected', 'true')
    assert cards.nth(2).bounding_box()['y'] == before
    search = page.locator('.target-toolbar input').first
    search.fill('studio_13')
    expect(cards).to_have_count(1)
    page.locator('.model-locate').click()
    expect(cards.nth(1)).to_be_focused()
    expect(search).to_have_value('')
    pagination = page.locator('.model-pagination .n-pagination-item--button')
    pagination.last.click()
    expect(cards).to_have_count(2)
    cards.last.click()
    pagination.first.click()
    page.locator('.model-locate').click()
    expect(cards).to_have_count(2)
    expect(cards.last).to_be_focused()

    modes = page.locator('.mode-switch .n-radio-button')
    modes.nth(1).click()
    first.click()
    expect(first.locator('.target-row__check')).to_be_visible()
    review = page.locator('.ensemble-review')
    review.click()
    expect(cards).to_have_count(1)
    review.click()
    expect(cards).to_have_count(2)
    expect(first).to_contain_text('studio_12')
    search.fill('studio_01')
    expect(cards).to_have_count(1)
    first.click()
    search.fill('studio_10')
    review.click()
    expect(cards).to_have_count(2)
    expect(search).to_have_value('')
    first.press('Space')
    expect(cards).to_have_count(1)
    expect(first).to_be_focused()
    review.click()
    expect(search).to_have_value('studio_10')
    review.click()
    first.press('Space')
    expect(review).to_be_disabled()
    expect(search).to_have_value('studio_10')
    assert page.evaluate('task.ensembleModels') == []
    modes.first.click()
    search.fill('')
    page.set_viewport_size({'width': 980, 'height': 680})
    first.press('ArrowDown')
    expect(cards.nth(1)).to_be_focused()


def check_ensemble_missing_stems(page):
    # The last model is on page two, initially hidden by a search.
    page.evaluate("""async () => {
      const model = (await import('/src/stores/model.ts')).useModelStore()
      model.models[13].configInstruments = ''
      task.ensembleModels = [model.models[1].name, model.models[13].name]
    }""")
    page.locator('.mode-switch .n-radio-button').nth(1).click()
    page.locator('.target-toolbar input').first.fill('studio_05')
    go = page.locator('.launch-bar__go')
    expect(go).to_have_attribute('data-action', 'locate')
    go.click()
    invalid = page.locator('.target-row').filter(has_text='studio_13')
    expect(invalid).to_be_focused()
    expect(invalid).to_have_attribute('aria-selected', 'true')
    expect(invalid).to_contain_text('无可用音轨')
    expect(invalid).to_be_in_viewport()
    page.keyboard.press('Space')
    expect(go).to_have_attribute('data-action', 'target')
    assert page.evaluate('task.ensembleModels') == ['studio_01.ckpt']
    assert page.evaluate('submissions') == 0


def check_workflow_save_formats(page):
    page.evaluate("""async () => {
      const settings = (await import('/src/stores/settings.ts')).useSettingsStore()
      settings.defaultFormat = 'flac'
      workflows.workflows = [{ id: 'save', name: 'Export', definition: {
        nodes: [
          {id: 1, type: 'pymss_load_audio', widgets_values: ['input.wav', '']},
          {id: 2, type: 'pymss_save_audio', widgets_values: ['wav']},
        ], links: [[1, 1, 0, 2, 0, 'AUDIO']],
      }}]
      workflows.selectedWorkflowId = 'save'
    }""")
    page.locator('.mode-switch .n-radio-button').last.click()
    output = page.locator('[data-guide="output-format"] .ofield__static')
    hint = page.locator('.launch-bar__text strong')
    expect(output).to_have_text('WAV')
    expect(hint).to_contain_text('Export · WAV')
    page.evaluate("""() => {
      const graph = workflows.workflows[0].definition
      graph.nodes.push({id: 3, type: 'pymss_save_audio', widgets_values: ['']})
      graph.links.push([2, 1, 0, 3, 0, 'AUDIO'])
    }""")
    expect(output).to_have_text('多种格式')
    expect(output).to_have_attribute('title', 'WAV / FLAC')
    expect(hint).to_contain_text('Export · 多种格式')
    page.evaluate("workflows.workflows[0].definition.nodes[1].widgets_values[0] = ''")
    expect(output).to_have_text('FLAC')
    expect(hint).to_contain_text('Export · FLAC')
    page.evaluate("workflows.workflows[0].definition.nodes[1].inputs = [{ name: 'output_format', link: 3 }]")
    expect(output).to_have_text('由工作流决定')
    expect(hint).to_contain_text('Export · 由工作流决定')
    assert page.evaluate('submissions') == 0


def check_navigation(page):
    controls = page.locator('.folder-file .file-chip__remove')
    controls.first.press('ArrowDown')
    expect(controls.nth(1)).to_be_focused()
    controls.nth(1).press('Enter')
    expect(controls.nth(1)).to_be_focused()
    for section in ['target', 'output', 'submit', 'inputs']:
        page.keyboard.press('F6')
        expect(page.locator(f'[data-section="{section}"] :focus')).to_have_count(1)
    page.keyboard.press('Shift+F6')
    go = page.locator('.launch-bar__go')
    expect(go).to_be_focused()
    count = page.locator('.stem-count')
    expect(count).to_contain_text('8/8')
    expect(page.locator('.stem-chips .n-checkbox').nth(5)).to_be_in_viewport(ratio=0.98)
    count.click()
    page.locator('.stem-selection-actions button').last.click()
    expect(go).to_have_attribute('data-action', 'stems')
    go.click()
    expect(page.locator('.stem-chips .n-checkbox').first).to_be_focused()
    page.keyboard.press('Space')
    expect(count).to_contain_text('1/8')
    expect(go).to_have_attribute('data-action', 'start')


def check_modes(page):
    go = page.locator('.launch-bar__go')
    modes = page.locator('.mode-switch .n-radio-button')
    modes.nth(1).click()
    expect(page.locator('.track-probe-note')).to_contain_text('第 1 条音轨')
    for _ in range(2):
        expect(go).to_have_attribute('data-action', 'target')
        go.click()
        page.keyboard.press('Enter')
    page.evaluate("task.ensembleStem = ''")
    expect(go).to_have_attribute('data-action', 'configure')
    go.click()
    expect(page.locator('.ensemble-modal')).to_be_visible()
    page.keyboard.press('F6')
    expect(page.locator('.ensemble-modal :focus')).to_have_count(1)
    page.keyboard.press('Escape')
    modes.first.click()
    assert page.evaluate("task.inputTrackSelection['C:/takes/1999.mkv']") == [1]
    assert page.evaluate('probes') == 3
    page.evaluate("""() => {
      workflows.workflows = [{
        id: 'two-inputs', name: 'Duet', definition: {nodes: [
          {id: 1, type: 'pymss_load_audio'}, {id: 2, type: 'pymss_load_audio'},
          {id: 3, type: 'pymss_save_audio'},
        ], links: []},
      }]
      workflows.selectWorkflow = id => { window.targetId = id }
    }""")
    modes.last.click()
    expect(page.locator('.track-probe-note')).to_contain_text('第 1 条音轨')
    page.locator('.workflow-target--restricted').press('Enter')
    page.wait_for_function("location.hash.startsWith('#/workflows')")
    assert page.evaluate('targetId') == 'two-inputs'
    assert page.evaluate('submissions') == 0


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('--base-url', default='http://localhost:1420')
    args = parser.parse_args()
    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(headless=True)
        try:
            page = browser.new_page(viewport={'width': 980, 'height': 680}, locale='zh-CN')
            page.set_default_timeout(6000)
            errors = []
            page.on('pageerror', lambda error: errors.append(str(error)))
            prepare_page(page, args.base_url)
            check_recovery(page)
            check_folder_tools(page)
            check_visual_hierarchy(page)
            check_navigation(page)
            check_modes(page)
            page = browser.new_page(viewport={'width': 1234, 'height': 844}, locale='zh-CN')
            page.set_default_timeout(6000)
            page.on('pageerror', lambda error: errors.append(str(error)))
            prepare_page(page, args.base_url)
            check_model_cards(page)
            check_ensemble_missing_stems(page)
            check_workflow_save_formats(page)
            page = browser.new_page(viewport={'width': 1280, 'height': 840}, locale='zh-CN')
            page.set_default_timeout(6000)
            page.on('pageerror', lambda error: errors.append(str(error)))
            prepare_page(page, args.base_url)
            check_cancel_targets(page)
            assert not errors, errors
            print('Separation recovery, keyboard navigation, mode transitions and model cards passed.')
        finally:
            browser.close()
