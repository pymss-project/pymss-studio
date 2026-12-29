"""Verify workflow keyboard alternatives against a running Vite server."""
import argparse
import json
from pathlib import Path

from playwright.sync_api import expect, sync_playwright

parser = argparse.ArgumentParser()
parser.add_argument('--base-url', default='http://127.0.0.1:1420')
parser.add_argument('--output', default='artifacts/workflow-accessibility')
args = parser.parse_args()
output = Path(args.output)
output.mkdir(parents=True, exist_ok=True)

with sync_playwright() as playwright:
    browser = playwright.chromium.launch(headless=True)
    try:
        page = browser.new_page(viewport={'width': 1680, 'height': 1050})
        page.set_default_timeout(8000)
        errors = []
        page.on('pageerror', lambda error: errors.append(str(error)))
        checks = []
        page.goto(args.base_url + '/tests/fixtures/workflow-accessibility.html', wait_until='networkidle')
        assert page.locator('.simple-node-editor__canvas').bounding_box()['height'] > 300
        page.evaluate('''async () => {
          const { useModelStore } = await import('/src/stores/model.ts')
          const defaults = {chunk_size: 640000, overlap_size: 153600, batch_size: 2, standardize: false, normalize: false}
          const resolution = {version: 1, fingerprint: 'workflow-ui', sampleRate: 44100, defaults,
            capabilities: Object.fromEntries(Object.keys(defaults).map(key => [key, {kind: 'free'}])), overlap: {kind: 'samples'}}
          useModelStore().models = workflowA11y.models.map(m => ({...m, modelType: 'bs_roformer', inferenceParamMeta: {resolution}}))
        }''')
        def open_step_parameters():
            page.locator('[data-simple-node="step1"] > header').click(button='right')
            page.get_by_text('分离参数', exact=True).last.click()
        open_step_parameters()
        parameter_dialog = page.locator('.workflow-inference-dialog')
        expect(parameter_dialog).to_have_css('width', '700px')
        overlap = parameter_dialog.get_by_role('textbox', name='重叠比例 (%)', exact=True)
        expect(overlap).to_have_value('24')
        expect(parameter_dialog.get_by_role('button', name='按采样点编辑')).to_have_count(0)
        expect(parameter_dialog.get_by_role('textbox', name='分块时长 (秒)', exact=True)).to_have_value('14.512')
        expect(parameter_dialog.locator('label').filter(has_text='重叠比例（跟随）')).to_be_visible()
        expect(parameter_dialog.get_by_role('button', name='应用', exact=True)).to_be_disabled()
        batch = parameter_dialog.get_by_role('textbox', name='批量大小', exact=True)
        expect(batch).to_have_value('2')
        expect(parameter_dialog.locator('label').filter(has_text='批量大小（跟随）')).to_be_visible()
        batch.focus()
        batch.press('Tab')
        expect(parameter_dialog.get_by_role('button', name='应用', exact=True)).to_be_disabled()
        parameter_dialog.get_by_role('button', name='增加批量大小', exact=True).click()
        expect(batch).to_have_value('3')
        expect(parameter_dialog.locator('label').filter(has_text='批量大小（跟随）')).to_have_count(0)
        batch.press('ArrowDown')
        expect(batch).to_have_value('2')
        standardize = parameter_dialog.get_by_role('switch', name='输入标准化', exact=True)
        expect(standardize).not_to_be_checked()
        standardize.click()
        expect(standardize).to_be_checked()
        parameter_dialog.get_by_role('button', name='输入标准化 · 恢复跟随', exact=True).click()
        expect(standardize).not_to_be_checked()
        parameter_dialog.get_by_role('button', name='平衡', exact=True).click()
        expect(parameter_dialog.locator('figcaption')).to_contain_text('50%')
        parameter_dialog.get_by_role('button', name='分块时长 · 恢复跟随', exact=True).click()
        overlap.fill('25')
        overlap.press('Enter')
        parameter_dialog.get_by_role('button', name='应用', exact=True).click()
        expect(parameter_dialog).not_to_be_visible()
        assert page.evaluate('workflowA11y.state.draft.steps[0].inferenceParams') == {'overlap_size': 160000, 'batch_size': 2}
        step_dot = page.locator('[data-simple-node="step1"]').get_by_role('img', name='已单独设置参数')
        expect(step_dot).to_be_visible()
        expect(page.locator('[data-simple-node="step2"]').get_by_role('img', name='已单独设置参数')).to_have_count(0)
        open_step_parameters()
        parameter_dialog.get_by_role('button', name='全部恢复继承').click()
        page.set_viewport_size({'width': 360, 'height': 640})
        expect(parameter_dialog).to_have_css('width', '328px')
        expect(parameter_dialog.get_by_role('button', name='应用', exact=True)).to_be_in_viewport()
        parameter_dialog.get_by_role('button', name='应用', exact=True).click()
        expect(parameter_dialog).not_to_be_visible()
        assert not page.evaluate('workflowA11y.state.draft.steps[0].inferenceParams || null')
        expect(step_dot).to_have_count(0)
        page.set_viewport_size({'width': 1680, 'height': 1050})
        checks.append('simple step parameters use the separation controls, support inherited edits, and fit a narrow viewport')
        page.get_by_role('button', name='适应视图', exact=True).focus()
        page.keyboard.press('Enter')
        def idle_port_reads():
            return page.evaluate('''async () => {
              await new Promise(resolve => setTimeout(resolve, 250))
              const original = Element.prototype.getBoundingClientRect
              let count = 0
              Element.prototype.getBoundingClientRect = function (...args) {
                if (this.matches('.simple-node-editor__world, .simple-port i, .simple-ensemble-output-port i, .simple-save-row__port')) count++
                return original.apply(this, args)
              }
              try {
                await new Promise(resolve => setTimeout(resolve, 250))
                return count
              } finally { Element.prototype.getBoundingClientRect = original }
            }''')

        assert idle_port_reads() == 0, 'A stationary canvas must not continuously measure its ports'
        checks.append('stationary canvas has no repeated port measurement loop')
        saved_vocals = page.get_by_role('button', name='分离步骤 1 · Model 1 · vocals · 已连接保存', exact=True)
        expect(saved_vocals).to_have_attribute('aria-pressed', 'true')
        saved_vocals.focus()
        saved_vocals.press('Enter')
        unsaved_vocals = page.get_by_role('button', name='分离步骤 1 · Model 1 · vocals · 保存音轨', exact=True)
        expect(unsaved_vocals).to_have_attribute('aria-pressed', 'false')
        unsaved_vocals.press('Space')
        expect(saved_vocals).to_have_attribute('aria-pressed', 'true')
        saved_ensemble = page.get_by_role('button', name='Ensemble 融合 1 · Ensemble · 已连接保存', exact=True)
        expect(saved_ensemble).to_have_attribute('aria-pressed', 'true')
        saved_ensemble.focus()
        saved_ensemble.press('Enter')
        unsaved_ensemble = page.get_by_role('button', name='Ensemble 融合 1 · Ensemble · 保存音轨', exact=True)
        expect(unsaved_ensemble).to_have_attribute('aria-pressed', 'false')
        unsaved_ensemble.press('Space')
        expect(saved_ensemble).to_have_attribute('aria-pressed', 'true')
        checks.append('save buttons identify each node and stem, and expose the toggled state to keyboard users')
        page.evaluate('''() => {
          const draft = workflowA11y.state.draft
          draft.ensembles.push({...JSON.parse(JSON.stringify(draft.ensembles[0])), id: 'ensemble2', outputStem: 'Second', save: ''})
          draft.ui.nodes.ensemble2 = {x: 1100, y: 620}
        }''')
        for node in [1, 2]:
            weight = page.get_by_label(f'Ensemble 融合 {node} · 输入 1 · Model 1 · vocals · 权重', exact=True)
            expect(weight).to_have_count(1)
            expect(weight).to_be_visible()
        page.evaluate('''() => {
          workflowA11y.state.draft.ensembles.pop()
          delete workflowA11y.state.draft.ui.nodes.ensemble2
        }''')
        checks.append('weights remain distinguishable when multiple ensemble nodes share a source')
        source = page.get_by_role('combobox', name='Ensemble 融合 1 · 输入 1来源', exact=True)
        source.focus()
        page.keyboard.press('Enter')
        expect(page.get_by_role('option', name='Model 2 · vocals', exact=True)).to_have_count(0)
        expect(page.get_by_role('option', name='Model 1 · vocals', exact=True)).to_be_enabled()
        assert idle_port_reads() == 0, 'Opening a menu must not restart the canvas layout loop'
        checks.append('unavailable sources are hidden, the current source remains selectable and the open menu stays idle')
        page.keyboard.press('Home')
        expect(page.get_by_role('option', name='原始输入', exact=True)).to_be_focused()
        page.keyboard.press('ArrowDown')
        expect(page.get_by_role('option', name='Model 1 · vocals', exact=True)).to_be_focused()
        page.keyboard.press('ArrowDown')
        expect(page.get_by_role('option', name='Model 1 · instrumental', exact=True)).to_be_focused()
        page.keyboard.press('Enter')
        assert page.evaluate('workflowA11y.state.draft.ensembles[0].inputs[0].source') == 'step1.instrumental'
        expect(source).to_be_focused()
        page.get_by_role('button', name='撤销', exact=True).focus()
        page.keyboard.press('Enter')
        assert page.evaluate('workflowA11y.state.draft.ensembles[0].inputs[0].source') == 'step1.vocals'
        page.get_by_role('button', name='重做', exact=True).focus()
        page.keyboard.press('Enter')
        assert page.evaluate('workflowA11y.state.draft.ensembles[0].inputs[0].source') == 'step1.instrumental'
        checks.append('ensemble source selection supports keyboard, rejects duplicate sources and preserves undo/redo')
        second_source = page.get_by_role('combobox', name='Ensemble 融合 1 · 输入 2来源', exact=True)
        second_source.focus()
        second_source.press('Enter')
        expect(page.get_by_role('option', name='Model 1 · instrumental', exact=True)).to_have_count(0)
        expect(page.get_by_role('option', name='Model 1 · vocals', exact=True)).to_be_enabled()
        page.keyboard.press('Escape')
        checks.append('source availability updates after another input changes')

        original_sources = page.evaluate('''() => ({stepInput: workflowA11y.state.draft.steps[1].input,
          secondSource: workflowA11y.state.draft.ensembles[0].inputs[1].source})''')
        page.evaluate('''() => {
          const draft = workflowA11y.state.draft, ensemble = draft.ensembles[0]
          ensemble.inputs[1].source = 'step1.vocals'
          draft.steps[1].input = ensemble.id + '.' + ensemble.outputStem
        }''')
        source.focus()
        source.press('Enter')
        expect(page.get_by_role('option', name='Model 2 · vocals', exact=True)).to_have_count(0)
        expect(page.get_by_role('option', name='Model 2 · instrumental', exact=True)).to_have_count(0)
        expect(page.get_by_role('option', name='Model 1 · instrumental', exact=True)).to_be_enabled()
        page.keyboard.press('Escape')
        page.evaluate('''original => {
          workflowA11y.state.draft.steps[1].input = original.stepInput
          workflowA11y.state.draft.ensembles[0].inputs[1].source = original.secondSource
        }''', original_sources)
        source.focus()
        source.press('Enter')
        expect(page.get_by_role('option', name='Model 2 · instrumental', exact=True)).to_be_enabled()
        page.keyboard.press('Escape')
        checks.append('cyclic sources are hidden and return when the conflicting dependency is removed')

        def expect_wire_attached(source_selector, target_selector):
            page.wait_for_function('''({sourceSelector, targetSelector}) => {
              const center = selector => {
                const port = document.querySelector(selector)
                const rect = (port.querySelector('i') || port).getBoundingClientRect()
                return {x: rect.left + rect.width / 2, y: rect.top + rect.height / 2}
              }
              const source = center(sourceSelector), target = center(targetSelector)
              return [...document.querySelectorAll('.simple-node-editor__edge')].some(path => {
                const matrix = path.getScreenCTM()
                const start = path.getPointAtLength(0).matrixTransform(matrix)
                const end = path.getPointAtLength(path.getTotalLength()).matrixTransform(matrix)
                return Math.hypot(start.x - source.x, start.y - source.y) < 2 && Math.hypot(end.x - target.x, end.y - target.y) < 2
              })
            }''', arg={'sourceSelector': source_selector, 'targetSelector': target_selector})

        header = page.locator('[data-simple-node="step1"] > header strong')
        box = header.bounding_box()
        page.mouse.move(box['x'] + 10, box['y'] + 5)
        page.mouse.down()
        page.mouse.move(box['x'] + 70, box['y'] + 35, steps=6)
        page.mouse.up()
        expect_wire_attached('[data-simple-source="input"]', '[data-simple-target="step:step1"]')
        page.get_by_role('button', name='撤销', exact=True).click()
        expect_wire_attached('[data-simple-source="input"]', '[data-simple-target="step:step1"]')
        page.get_by_role('button', name='重做', exact=True).click()
        expect_wire_attached('[data-simple-source="input"]', '[data-simple-target="step:step1"]')
        for _ in range(2):
            page.evaluate('workflowA11y.state.draft.steps[0].stems.reverse()')
            expect_wire_attached('[data-simple-source="step1.instrumental"]', '[data-simple-target="ensemble:ensemble1:0"]')
        old_zoom = page.evaluate('workflowA11y.state.draft.ui.viewport.zoom')
        page.evaluate('workflowA11y.state.draft.ui.viewport.zoom *= 0.9')
        expect_wire_attached('[data-simple-source="step1.instrumental"]', '[data-simple-target="ensemble:ensemble1:0"]')
        page.evaluate('zoom => workflowA11y.state.draft.ui.viewport.zoom = zoom', old_zoom)
        expect_wire_attached('[data-simple-source="step1.instrumental"]', '[data-simple-target="ensemble:ensemble1:0"]')
        assert idle_port_reads() == 0
        checks.append('wires remain attached after node drag, undo/redo, stem reorder and zoom; the canvas settles again')
        step_input = page.locator('[data-simple-node="step1"]').get_by_role('combobox', name='输入来源', exact=True)
        step_input.focus()
        page.keyboard.press('Enter')
        expect(page.get_by_role('option', name='Ensemble 融合 · Ensemble', exact=True)).to_have_count(0)
        page.keyboard.press('Escape')
        checks.append('source options exclude a connection that would introduce a cycle')
        page.get_by_role('button', name='清空选择: Ensemble 融合 1 · 输入 1来源', exact=True).focus()
        page.keyboard.press('Enter')
        assert page.evaluate('workflowA11y.state.draft.ensembles[0].inputs[0].source') == ''
        source.focus()
        page.keyboard.press('Enter')
        expect(page.get_by_role('listbox')).to_be_visible()
        page.wait_for_function("document.activeElement?.getAttribute('role') === 'option'")
        page.keyboard.press('Home')
        expect(page.get_by_role('option', name='原始输入', exact=True)).to_be_focused()
        page.keyboard.press('ArrowDown')
        expect(page.get_by_role('option', name='Model 1 · vocals', exact=True)).to_be_focused()
        page.keyboard.press('ArrowDown')
        expect(page.get_by_role('option', name='Model 1 · instrumental', exact=True)).to_be_focused()
        page.keyboard.press('Enter')
        assert page.evaluate('workflowA11y.state.draft.ensembles[0].inputs[0].source') == 'step1.instrumental'
        page.screenshot(path=str(output / 'source-selection.png'), full_page=True)
        output_port = page.locator('[data-simple-source="step1.vocals"]')
        input_port = page.locator('[data-simple-target="ensemble:ensemble1:0"]')
        source_box = output_port.bounding_box()
        target_box = input_port.bounding_box()
        page.mouse.move(source_box['x'] + source_box['width'] / 2, source_box['y'] + source_box['height'] / 2)
        page.mouse.down()
        page.mouse.move(target_box['x'] + target_box['width'] / 2, target_box['y'] + target_box['height'] / 2, steps=8)
        page.mouse.up()
        assert page.evaluate('workflowA11y.state.draft.ensembles[0].inputs[0].source') == 'step1.vocals'
        assert page.evaluate("document.activeElement.closest('[aria-hidden=true]') === null")
        checks.append('pointer cable editing still works and pointer-only ports do not capture keyboard focus')

        expect(page.get_by_role('button', name='连接管理', exact=True)).to_have_count(0)
        edge = page.locator('.simple-node-editor__edge-hit').first
        visible_point = edge.evaluate("""element => {
          const length = element.getTotalLength()
          for (const fraction of [0.5, 0.6, 0.7, 0.8, 0.9, 0.4, 0.3, 0.2, 0.1]) {
            const point = element.getPointAtLength(length * fraction)
            const screen = new DOMPoint(point.x, point.y).matrixTransform(element.getScreenCTM())
            const hit = document.elementFromPoint(screen.x, screen.y)
            if (hit === element || (hit?.matches('path') && hit.parentElement === element.parentElement)) return {x: screen.x, y: screen.y}
          }
          return null
        }""")
        assert visible_point, 'The edge must have a visible clickable segment'
        page.mouse.click(visible_point['x'], visible_point['y'])
        assert page.evaluate('workflowA11y.state.draft.steps[0].input') == ''
        page.get_by_role('button', name='撤销', exact=True).focus()
        page.keyboard.press('Enter')
        assert page.evaluate('workflowA11y.state.draft.steps[0].input') == 'input'
        page.get_by_role('button', name='重做', exact=True).focus()
        page.keyboard.press('Enter')
        assert page.evaluate('workflowA11y.state.draft.steps[0].input') == ''
        page.get_by_role('button', name='撤销', exact=True).focus()
        page.keyboard.press('Enter')
        checks.append('connection manager is absent; clicking an edge still disconnects it with undo/redo')

        page.evaluate('workflowA11y.state.readonly = true')
        for control in page.locator('.simple-node [role="combobox"]').all():
            expect(control).to_be_disabled()
        for port in page.locator('.simple-port, .simple-ensemble-output-port, .simple-save-drop-target').all():
            expect(port).to_have_attribute('tabindex', '-1')
            expect(port).to_have_attribute('aria-hidden', 'true')
        before_readonly = page.evaluate('JSON.stringify({steps:workflowA11y.state.draft.steps,ensembles:workflowA11y.state.draft.ensembles})')
        page.get_by_role('button', name='适应视图', exact=True).focus()
        page.keyboard.press('Control+z')
        page.keyboard.press('Control+y')
        assert page.evaluate('JSON.stringify({steps:workflowA11y.state.draft.steps,ensembles:workflowA11y.state.draft.ensembles})') == before_readonly
        page.locator('.simple-node-editor__canvas').dispatch_event('contextmenu', {'button': 2, 'clientX': 70, 'clientY': 150})
        page.locator('.simple-node-editor__canvas').dispatch_event('dblclick', {'button': 0, 'clientX': 70, 'clientY': 150})
        expect(page.get_by_role('menu')).to_have_count(0)
        expect(page.get_by_role('dialog')).to_have_count(0)
        checks.append('readonly snapshots cannot edit and pointer-only ports leave Tab order')

        page.evaluate("workflowA11y.state.mode='bindings'")
        expect(page.locator('.binding-file')).to_have_count(3)
        expect(page.locator('.file-order-controls')).to_have_count(0)
        assert page.evaluate("workflowA11y.workbench.session('a11y').bindings.inputs.input.files") == [r'C:\音频\one.wav', 'C:/two.wav', 'C:/three.wav']
        page.get_by_role('button', name='移除 one.wav', exact=True).focus()
        page.keyboard.press('Enter')
        expect(page.locator('.binding-file')).to_have_count(2)
        checks.append('workbench file list has no added order controls and retains keyboard removal')
        page.screenshot(path=str(output / 'workbench-input.png'), full_page=True)

        page.evaluate("workflowA11y.state.mode='advanced'")
        canvas = page.locator('canvas.lg-canvas')
        expect(canvas).to_be_visible()
        page.wait_for_function("workflowA11y.state.advancedDefinition?.nodes?.length > 0")
        starter = page.evaluate("workflowA11y.state.advancedDefinition")
        separator = next(node for node in starter["nodes"] if node["type"] == "pymss_mss_separate")
        params = next(port for port in separator["inputs"] if port["name"] == "params")
        assert params.get("link") is None
        assert not separator.get("properties", {}).get("studioInferenceOverrides")
        checks.append('a new graph inherits separation settings without any node or linked parameter overrides')
        page.evaluate('''id => {
          const definition = JSON.parse(JSON.stringify(workflowA11y.state.advancedDefinition))
          definition.nodes.find(node => node.id === id).widgets_values[0] = 'Model 1'
          workflowA11y.state.advancedDefinition = definition
        }''', separator['id'])
        viewport = starter['extra']['ds']
        scale, offset = viewport['scale'], viewport['offset']
        right = (separator['pos'][0] + separator['size'][0] + offset[0]) * scale
        title_y = (separator['pos'][1] - 15 + offset[1]) * scale
        marker_pos = [right - 34 * scale, title_y]
        def advanced_dot_visible():
            return canvas.evaluate('''async (el, [x,y]) => {
              await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
              const pixels = el.getContext('2d').getImageData(Math.round(x*el.width/el.clientWidth)-2,
                Math.round(y*el.height/el.clientHeight)-2, 5, 5).data
              return pixels.some((r,i) => i%4===0 && r===135 && pixels[i+1]===183 && pixels[i+2]===255)
            }''', marker_pos)
        assert not advanced_dot_visible()
        canvas.click(position={'x': right - 14 * scale, 'y': title_y})
        expect(parameter_dialog).to_be_visible()
        expect(parameter_dialog.get_by_text('Model 1', exact=True)).to_be_visible()
        expect(parameter_dialog.get_by_role('textbox', name='重叠比例 (%)', exact=True)).to_have_value('24')
        expect(parameter_dialog.get_by_role('button', name='按采样点编辑')).to_have_count(0)
        advanced_batch = parameter_dialog.get_by_role('textbox', name='批量大小', exact=True)
        expect(advanced_batch).to_have_value('2')
        advanced_batch.fill('3')
        advanced_batch.press('Enter')
        parameter_dialog.get_by_role('button', name='应用', exact=True).click()
        expect(parameter_dialog).not_to_be_visible()
        assert advanced_dot_visible()
        page.get_by_role('button', name='撤销', exact=True).click()
        assert not advanced_dot_visible()
        checks.append('advanced node settings open from the title and the rendered override dot follows undo')
        description_id = canvas.get_attribute('aria-describedby')
        assert description_id
        expected_description = '高级画布暂不支持通过读屏软件编辑节点和连线。需要键盘编辑时，请在工作流库新建简易工作流。'
        expect(canvas).to_have_accessible_description(expected_description)
        page.get_by_role('button', name='键盘与读屏说明', exact=True).press('Enter')
        help_text = page.locator('.canvas-help-popover')
        expect(help_text).to_be_visible()
        expect(help_text).to_have_text(expected_description)
        checks.append('advanced canvas exposes its support limitation and simple-editor guidance as an accessible description')

        page.evaluate("workflowA11y.state.mode='bindings'")
        expect(canvas).to_have_count(0)
        vr_nodes = page.evaluate('''async () => {
          const { useModelStore } = await import('/src/stores/model.ts')
          const graph = await (await fetch('/tests/fixtures/comfy-mss/example_vr_separate.json')).json()
          const separator = graph.nodes.find(node => node.type === 'vr_separate')
          const source = graph.nodes.find(node => node.type === 'pymss_vr_params')
          const defaults = {batch_size: 2, window_size: 512, aggression: 5, enable_post_process: false,
            post_process_threshold: 0.2, high_end_process: false, normalize: false}
          const capabilities = Object.fromEntries(Object.keys(defaults).map(key => [key, {kind: 'free'}]))
          capabilities.window_size = {kind: 'unknown'}
          const resolution = {version: 1, fingerprint: 'workflow-ui-vr', sampleRate: 44100, defaults, capabilities, overlap: {kind: 'unknown'}}
          const name = '3_HP-Vocal-UVR.pth'
          const model = {name, modelType: 'vr', downloaded: true, supported: true, stems: ['vocals', 'instrumental'],
            inferenceParamMeta: {resolution}}
          useModelStore().models.push(model)
          separator.widgets_values[0] = name
          workflowA11y.state.advancedDefinition = graph
          workflowA11y.state.mode = 'advanced'
          return {separator: separator.id, source: source.id, model}
        }''')
        expect(canvas).to_be_visible()
        expect(page.locator('.canvas-loading')).to_have_count(0)
        definition = page.evaluate("workflowA11y.state.advancedDefinition")
        separator = next(node for node in definition['nodes'] if node['id'] == vr_nodes['separator'])
        source = next(node for node in definition['nodes'] if node['id'] == vr_nodes['source'])
        viewport = definition['extra']['ds']
        scale, offset = viewport['scale'], viewport['offset']
        vr_settings = {
            'x': (separator['pos'][0] + separator['size'][0] + offset[0] - 14) * scale,
            'y': (separator['pos'][1] - 15 + offset[1]) * scale,
        }
        canvas.click(position=vr_settings)
        expect(parameter_dialog.get_by_text('3_HP-Vocal-UVR.pth', exact=True)).to_be_visible()
        expect(parameter_dialog).to_have_attribute('aria-busy', 'false')
        expect(parameter_dialog.get_by_role('textbox', name='批量大小', exact=True)).to_have_value('1')
        expect(parameter_dialog.get_by_role('textbox', name='VR Aggression', exact=True)).to_have_value('5')
        expect(parameter_dialog.locator('[data-parameter-guide="window_size"] output')).to_have_text('512')
        expect(parameter_dialog.get_by_role('slider')).to_have_count(0)
        normalize_vr = parameter_dialog.get_by_role('switch', name='输出归一化', exact=True)
        expect(normalize_vr).not_to_be_checked()
        expect(parameter_dialog.get_by_role('switch', name='启用 TTA', exact=True)).not_to_be_checked()
        def settings_layout(dialog):
            return dialog.evaluate('''dialog => {
              const header = getComputedStyle(dialog.querySelector('.n-card-header'))
              const footer = getComputedStyle(dialog.querySelector('.n-card__footer, .n-card-footer'))
              const title = getComputedStyle(dialog.querySelector('.n-card-header__main'))
              const grid = getComputedStyle(dialog.querySelector('.parameter-secondary-grid'))
              const tta = dialog.querySelector('.settings-tta').getBoundingClientRect()
              return {
                width: dialog.getBoundingClientRect().width,
                title: [title.fontSize, title.fontWeight, header.padding],
                footer: [footer.padding, footer.borderTopWidth],
                columns: grid.gridTemplateColumns.split(' '),
                tta: [tta.width, tta.height],
              }
            }''')
        workflow_layout = settings_layout(parameter_dialog)
        assert len(workflow_layout['columns']) == 3
        parameter_dialog.screenshot(path=str(output / 'advanced-workflow-vr-settings.png'))
        normalize_vr.click()
        expect(normalize_vr).to_be_checked()
        parameter_dialog.get_by_role('button', name='应用', exact=True).click()
        expect(parameter_dialog).not_to_be_visible()
        definition = page.evaluate("workflowA11y.state.advancedDefinition")
        assert next(node for node in definition['nodes'] if node['id'] == vr_nodes['separator'])['properties']['studioInferenceOverrides'] == {'normalize': True}
        assert next(node for node in definition['nodes'] if node['id'] == vr_nodes['source'])['widgets_values'] == source['widgets_values']
        canvas.click(position=vr_settings)
        expect(normalize_vr).to_be_checked()
        parameter_dialog.get_by_role('button', name='输出归一化 · 恢复跟随', exact=True).click()
        expect(normalize_vr).not_to_be_checked()
        parameter_dialog.get_by_role('button', name='应用', exact=True).click()
        expect(parameter_dialog).not_to_be_visible()
        checks.append('advanced VR nodes share the separation controls and reset overrides to the linked parameter values')

        page.evaluate("workflowA11y.state.mode='bindings'")
        expect(canvas).to_have_count(0)
        page.evaluate('''async ({separator, source, model}) => {
          const { useModelStore } = await import('/src/stores/model.ts')
          const resolution = model.inferenceParamMeta.resolution
          let attempts = 0
          useModelStore().getWorkflowParameterMetadata = async (_target, _dir, fetchConfig) => {
            if (!fetchConfig) return {resolution, missingCatalogConfig: true}
            if (++attempts === 1) throw new Error('Config download failed')
            return {resolution: {...resolution, defaults: {...resolution.defaults, batch_size: 3}}, missingCatalogConfig: false}
          }
          const graph = JSON.parse(JSON.stringify(workflowA11y.state.advancedDefinition))
          const params = graph.nodes.find(node => node.id === separator).inputs.find(port => port.name === 'params')
          const link = params.link
          params.link = null
          graph.links = graph.links.filter(edge => edge[0] !== link)
          for (const port of graph.nodes.find(node => node.id === source).outputs) {
            port.links = port.links?.filter(id => id !== link)
          }
          workflowA11y.state.advancedDefinition = graph
          workflowA11y.state.mode = 'advanced'
        }''', vr_nodes)
        expect(canvas).to_be_visible()
        expect(page.locator('.canvas-loading')).to_have_count(0)
        canvas.click(position=vr_settings)
        fetch_config = parameter_dialog.get_by_role('button', name='下载参数配置', exact=True)
        vr_batch = parameter_dialog.get_by_role('textbox', name='批量大小', exact=True)
        expect(fetch_config).to_be_visible()
        expect(vr_batch).to_have_value('')
        expect(vr_batch).to_have_attribute('placeholder', '运行时确定')
        fetch_config.click()
        expect(parameter_dialog.get_by_text('Config download failed', exact=True)).to_be_visible()
        fetch_config.click()
        expect(fetch_config).not_to_be_visible()
        expect(vr_batch).to_have_value('3')
        parameter_dialog.get_by_role('button', name='取消', exact=True).click()
        expect(parameter_dialog).not_to_be_visible()
        checks.append('the VR node shows unresolved inherited values until its configuration is downloaded and allows retry')

        page.add_init_script("localStorage.setItem('pymss-studio:app-settings',JSON.stringify({startupOnboardingSeen:true,beginnerGuideInvitationSeen:true,beginnerGuideProgress:{status:'skipped',step:0},locale:'zh-CN',animationsEnabled:false,themeMode:'light',themeAccent:'blue'}))")
        page.goto(args.base_url + '/', wait_until='networkidle')
        page.evaluate("""async () => {
          const [{useTaskStore},{useSettingsStore},{useBeginnerGuideStore}] = await Promise.all([
            import('/src/stores/task.ts'),import('/src/stores/settings.ts'),import('/src/stores/beginnerGuide.ts')])
          const settings=useSettingsStore();settings.startupOnboardingSeen=true;settings.locale='zh-CN';settings.animationsEnabled=false
          useBeginnerGuideStore().end('skipped')
          const task = useTaskStore()
          task.separateTemporaryOutputDir = /^win/i.test(navigator.platform) ? 'C:/Outputs' : '/tmp/outputs'
          task.clearInputFiles()
          task.addInputFiles([['C:','音频','one.wav'].join(String.fromCharCode(92)),'C:/two.wav','C:/three.wav'])
          window.inputTask=task
        }""")
        expect(page.locator('.file-chip')).to_have_count(3)
        expect(page.locator('.output-directory-error')).to_have_count(0)
        expect(page.locator('.file-order-controls')).to_have_count(0)

        def drag_first_input_to_third():
            rows = page.locator('.file-chip')
            handle = rows.first.locator('.file-chip__handle').bounding_box()
            target = rows.nth(2).bounding_box()
            page.mouse.move(handle['x'] + handle['width'] / 2, handle['y'] + handle['height'] / 2)
            page.mouse.down()
            page.mouse.move(target['x'] + 30, target['y'] + target['height'] * 0.8, steps=8)
            page.mouse.up()
            expect(page.locator('.file-chip--dragging')).to_have_count(0)

        drag_first_input_to_third()
        assert page.evaluate('inputTask.inputFiles') == ['C:/two.wav', 'C:/three.wav', r'C:\音频\one.wav']
        page.screenshot(path=str(output / 'input-list.png'), full_page=True)
        checks.append('main input list has no added order controls and preserves pointer drag ordering')

        original = page.evaluate('inputTask.inputFiles')
        modes = page.locator('[data-guide="separation-modes"] .n-radio-button')
        expect(modes).to_have_count(3)
        modes.last.click()
        expect(page.locator('.target-toolbar--single')).to_be_visible()
        modes.nth(1).click()
        assert page.evaluate('[inputTask.separateRunMode, inputTask.ensembleEnabled]') == ['model', True]
        modes.first.click()
        assert page.evaluate('[inputTask.separateRunMode, inputTask.ensembleEnabled]') == ['model', False]
        expect(page.locator('[data-guide="task-queue"]')).to_have_count(1)
        page.locator('.rail-card__clear').click()
        expect(page.locator('.file-chip')).to_have_count(0)
        page.locator('.rail-card__undo').click()
        assert page.evaluate('inputTask.inputFiles') == original
        checks.append('one mode switch preserves the batch and manual clear can restore its order')

        divider = page.locator('.rail-divider')
        output_panel = page.locator('.rail-card--output')
        initial_height = output_panel.evaluate('el => el.offsetHeight')
        divider.press('ArrowUp')
        resized = output_panel.evaluate('el => el.offsetHeight')
        assert resized > initial_height
        page.evaluate("location.hash = '#/results'")
        expect(page.locator('.results-page')).to_be_visible()
        page.evaluate("location.hash = '#/'")
        expect(divider).to_have_attribute('aria-valuenow', str(resized))
        divider.dblclick()
        expect(divider).to_have_attribute('aria-valuenow', str(initial_height))
        checks.append('input and output panel heights persist across pages and reset on double click')

        paths = [f'C:/source/{i}.wav' for i in range(55)]
        page.evaluate('paths => { inputTask.clearInputFiles(); inputTask.addInputFiles(paths) }', paths)
        rows = page.locator('.file-chip')
        expect(rows).to_have_count(25)
        page.locator('.source-pages .n-pagination-item--button').last.click()
        expect(rows.first).to_have_attribute('data-source-index', '25')
        drag_first_input_to_third()
        paths.insert(27, paths.pop(25))
        assert page.evaluate('inputTask.inputFiles') == paths
        rows.first.locator('.file-chip__handle').press('Enter')
        move = page.locator('.input-position-modal')
        move.locator('input').fill('54')
        move.locator('button[type=submit]').press('Enter')
        expect(rows.first).to_have_attribute('data-source-index', '50')
        paths.insert(53, paths.pop(25))
        assert page.evaluate('inputTask.inputFiles') == paths
        checks.append('second-page dragging and keyboard moves across pages use absolute source positions')

        page.evaluate('''() => {
          inputTask.clearInputFiles()
          const path = 'C:/session'
          const files = Array.from({ length: 2000 }, (_, i) => `${path}/sub/${String(i).padStart(4, '0')}.wav`)
          const previous = window.__TAURI_INTERNALS__
          window.__TAURI_INTERNALS__ = { async invoke(command, args) {
            if (command !== 'scan_media_paths' || !args.includeSources) throw Error(command)
            await new Promise(resolve => { window.finishScan = resolve })
            return { files, warnings: [], sources: [{ path, kind: 'directory', fileIndices: files.map((_, i) => i),
              warningIndices: [], skippedDuplicates: 0, skippedDuplicateDir: false }] }
          } }
          try { window.pendingScan = inputTask.addPaths([path]) }
          finally {
            if (previous) window.__TAURI_INTERNALS__ = previous
            else delete window.__TAURI_INTERNALS__
          }
        }''')
        page.evaluate("location.hash = '#/results'")
        expect(page.locator('.results-page')).to_be_visible()
        page.evaluate("location.hash = '#/'")
        expect(page.locator('.dropzone .n-spin')).to_be_visible()
        page.evaluate('async () => { finishScan(); await pendingScan }')
        checks.append('an in-progress directory scan survives leaving and reopening the separation page')
        expect(rows).to_have_count(1)
        members = page.locator('.folder-file')
        expect(members).to_have_count(0)
        page.locator('.folder-toggle').press('Enter')
        expect(members).to_have_count(25)
        page.evaluate('paths => inputTask.addInputFiles(paths)', paths[:15])
        expect(rows).to_have_count(16)
        first_file = rows.nth(1).locator('.file-chip__handle')

        def begin_folder_drag():
            first_file.evaluate("el => el.scrollIntoView({block: 'center'})")
            handle = first_file.bounding_box()
            page.mouse.move(handle['x'] + 7, handle['y'] + 15)
            page.mouse.down()
            page.mouse.move(handle['x'] + 7, handle['y'] + 9, steps=3)
            expect(members).to_have_count(0)

        begin_folder_drag()
        page.mouse.up()
        assert page.evaluate('inputTask.inputFiles.slice(2000)') == paths[:15]
        checks.append('collapsing a preceding folder during a short drag preserves the submitted order')

        page.set_viewport_size({'width': 1280, 'height': 840})
        page.locator('.folder-toggle').click()
        expect(members).to_have_count(25)
        begin_folder_drag()
        target = rows.nth(5).bounding_box()
        page.mouse.move(target['x'] + 50, target['y'] + target['height'] / 2, steps=12)
        expect(page.locator('.file-chip--target')).to_have_attribute('data-path', paths[4])
        page.mouse.up()
        assert page.evaluate('inputTask.inputFiles.slice(2000)') == paths[1:5] + paths[:1] + paths[5:15]
        page.set_viewport_size({'width': 1680, 'height': 1050})
        checks.append('after folder collapse the highlighted row and drop order follow the pointer')

        page.locator('.folder-toggle').click()
        expect(members).to_have_count(25)
        page.locator('.file-list').evaluate('el => { el.scrollTop = 640 }')
        expect(page.locator('.folder-toggle')).to_be_in_viewport()
        search = page.locator('.folder-filters input')
        expect(search).to_have_count(0)
        expect(page.locator('.folder-pager')).to_be_visible()
        page.locator('.folder-search').click()
        expect(search).to_be_focused()
        search.fill('sub/1999')
        expect(members).to_have_count(1)
        expect(search).to_be_in_viewport()
        expect(members).to_be_in_viewport()
        assert page.evaluate('inputTask.inputFiles.length') == 2015
        members.locator('.file-chip__remove').click()
        expect(members).to_have_count(0)
        assert page.evaluate('inputTask.inputFiles[1998]') == 'C:/session/sub/1998.wav'
        search.fill('')
        page.evaluate('inputTask.clearInputFiles(inputTask.inputFiles.slice(26))')
        expect(search).to_be_visible()
        page.evaluate('inputTask.removeInputFile(inputTask.inputFiles[25])')
        expect(search).to_be_visible()
        page.locator('.folder-search').click()
        expect(search).to_have_count(0)
        page.locator('.folder-search').click()
        expect(search).to_be_focused()
        search.fill('sub/0008')
        expect(members).to_have_count(1)
        search.press('Escape')
        expect(search).to_have_count(0)
        expect(members).to_have_count(25)
        page.evaluate('inputTask.clearInputFiles(inputTask.inputFiles.slice(9))')
        page.set_viewport_size({'width': 1280, 'height': 840})
        expect(members.last).to_be_in_viewport(ratio=0.99)
        page.set_viewport_size({'width': 980, 'height': 680})
        expect(page.locator('.launch-bar__go')).to_be_in_viewport(ratio=1)
        expect(members.nth(4)).to_be_in_viewport(ratio=0.99)
        page.set_viewport_size({'width': 1680, 'height': 1050})
        checks.append('small folders use on-demand search and the compact desktop keeps the launch button visible')
        page.evaluate("""() => {
          const folder = inputTask.inputEntries[0]
          const videos = ['first', 'second', 'third'].map(name => `${folder.path}/${name}.mkv`)
          inputTask.inputEntries = [{...folder, files: [...videos, ...folder.files]}]
          for (const path of videos) {
            inputTask.inputAudioTracks[path] = [1, 2].map(index => ({index, title: `Track ${index}`, language: 'en', channels: 2}))
            inputTask.inputTrackSelection[path] = []
          }
        }""")
        expect(members).to_have_count(12)
        first_video = members.first
        first_video.locator('.audio-track-picker__toggle').click()
        tracks = first_video.locator('.n-checkbox')
        tracks.first.click()
        expect(members).to_have_count(12)
        tracks.last.click()
        assert page.evaluate("inputTask.inputTrackSelection['C:/session/first.mkv']") == [1, 2]
        checks.append('ordinary track editing allows consecutive selections without switching to another issue')

        file_filter = page.get_by_role('combobox', name='筛选文件')
        file_filter.click()
        page.get_by_role('option', name='多音轨', exact=True).click()
        page.locator('.folder-search').click()
        search.fill('second')
        expect(members).to_have_count(1)
        members.locator('.file-chip__remove').click()
        expect(search).to_have_value('second')
        expect(file_filter).to_contain_text('多音轨')
        expect(members).to_have_count(0)
        checks.append('removing an issue during a search preserves the query and multiple-track filter')

        page.locator('.issue-button').click()
        expect(members).to_have_count(1)
        members.locator('.file-chip__remove').press('Enter')
        expect(members).to_have_count(10)
        expect(page.locator('.folder-toggle')).to_be_focused()
        page.keyboard.press('Enter')
        assert page.evaluate('inputTask.inputFiles.length') == 10
        checks.append('removing the last filtered issue returns focus to the folder and protects remaining files')

        page.locator('.folder-toggle').click()
        file_filter.click()
        page.get_by_role('option', name='多音轨', exact=True).click()
        expect(members).to_have_count(1)
        members.locator('.file-chip__remove').press('Enter')
        expect(members).to_have_count(9)
        expect(page.locator('.folder-toggle')).to_be_focused()
        page.keyboard.press('Enter')
        assert page.evaluate('inputTask.inputFiles.length') == 9
        checks.append('removing the last multitrack video cannot arm removal of a newly visible audio file')

        page.evaluate("""() => {
          const folder = inputTask.inputEntries[0]
          const video = `${folder.path}/last.mkv`
          inputTask.inputEntries = [{...folder, files: [video]}, {kind: 'file', path: 'C:/keep.wav'}]
          inputTask.inputAudioTracks[video] = [1, 2].map(index => ({index, title: `Track ${index}`, language: 'en', channels: 2}))
          inputTask.inputTrackSelection[video] = []
        }""")
        page.locator('.issue-button').click()
        members.locator('.file-chip__remove').press('Enter')
        expect(page.locator('.file-list')).to_be_focused()
        page.keyboard.press('Enter')
        assert page.evaluate('inputTask.inputFiles') == ['C:/keep.wav']
        checks.append('removing the entire issue folder cannot arm removal of the remaining loose file')

        page.evaluate('paths => { inputTask.clearInputFiles(); inputTask.addInputFiles(paths) }', original)
        checks.append('large folders open one page at a time and filtering preserves the full selection until removal')

        page.evaluate('''async entry => {
          const { useModelStore } = await import('/src/stores/model.ts')
          const store = useModelStore()
          store.ensureModelMetadata = async () => entry
          store.models = [entry]
          store.selectedInfo = entry
          store.selectedModel = entry.name
        }''', vr_nodes['model'])
        page.get_by_role('button', name='高级设置', exact=True).click()
        separation_dialog = page.get_by_role('dialog', name='高级设置', exact=True)
        separation_dialog.locator('.parameter-source-switch').get_by_text('自定义', exact=True).click()
        expect(separation_dialog.get_by_role('radio', name='自定义', exact=True)).to_be_checked()
        expect(separation_dialog.get_by_role('textbox', name='VR Aggression', exact=True)).to_have_value('5')
        assert settings_layout(separation_dialog) == workflow_layout
        separation_dialog.screenshot(path=str(output / 'separation-vr-settings.png'))
        checks.append('the same VR model has matching dialog, footer, parameter grid and TTA layout in both editors')

        normalize = separation_dialog.get_by_role('switch', name='输出归一化', exact=True)
        normalize_marker = separation_dialog.locator('[data-parameter-guide="normalize"] .parameter-source')
        expect(normalize_marker).to_have_count(0)
        normalize.click()
        expect(normalize_marker).to_have_attribute('data-source', 'custom')
        normalize.click()
        expect(normalize_marker).to_have_count(0)

        page.evaluate('''async name => {
          const { useModelStore } = await import('/src/stores/model.ts')
          useModelStore().modelInferenceOverrides[name] = { batch_size: 3 }
        }''', vr_nodes['model']['name'])
        batch_marker = separation_dialog.locator('[data-parameter-guide="batch_size"] .parameter-source')
        expect(batch_marker).to_have_attribute('data-source', 'model-library')
        separation_dialog.get_by_role('button', name='增加批量大小', exact=True).click()
        expect(batch_marker).to_have_attribute('data-source', 'custom')
        separation_dialog.get_by_role('button', name='减少批量大小', exact=True).click()
        # An explicitly chosen batch stays pinned even when it equals the library value.
        expect(separation_dialog.get_by_role('textbox', name='批量大小', exact=True)).to_have_value('3')
        expect(batch_marker).to_have_attribute('data-source', 'custom')
        separation_dialog.get_by_role('button', name='取消', exact=True).click()
        expect(separation_dialog).not_to_be_visible()

        page.evaluate('''async () => {
          const { useModelStore } = await import('/src/stores/model.ts')
          const store = useModelStore()
          const defaults = {chunk_size: 640000, overlap_size: 153611, batch_size: 2, normalize: false}
          const capabilities = Object.fromEntries(Object.keys(defaults).map(key => [key, {kind: 'free'}]))
          const resolution = {version: 1, fingerprint: 'workflow-ui-mss', sampleRate: 44100, defaults, capabilities, overlap: {kind: 'samples'}}
          const entry = {name: 'Model 1', modelType: 'bs_roformer', downloaded: true, supported: true,
            inferenceParamMeta: {resolution}}
          store.ensureModelMetadata = async () => entry
          store.models = [entry]
          store.selectedInfo = entry
          store.selectedModel = entry.name
        }''')
        page.get_by_role('button', name='高级设置', exact=True).click()
        separation_dialog.locator('.parameter-source-switch').get_by_text('自定义', exact=True).click()
        chunk = separation_dialog.get_by_role('textbox', name='分块时长 (秒)', exact=True)
        overlap = separation_dialog.get_by_role('textbox', name='重叠比例 (%)', exact=True)
        chunk_marker = separation_dialog.locator('[data-parameter-guide="chunk_size"] .parameter-source')
        overlap_marker = separation_dialog.locator('[data-parameter-guide="overlap_size"] .parameter-source')
        expect(chunk).to_have_value('14.512')
        expect(overlap).to_have_value('24')
        chunk.fill('12')
        chunk.press('Enter')
        expect(chunk_marker).to_have_attribute('data-source', 'custom')
        overlap.fill('37')
        overlap.press('Enter')
        expect(overlap_marker).to_have_attribute('data-source', 'custom')
        overlap.fill('24')
        overlap.press('Enter')
        expect(overlap_marker).to_have_count(0)
        expect(chunk_marker).to_have_attribute('data-source', 'custom')
        chunk.fill('14.512')
        chunk.press('Enter')
        expect(chunk_marker).to_have_count(0)
        expect(overlap_marker).to_have_count(0)
        checks.append('separation markers disappear when switches and rounded numeric values return to inherited values')

        separation_dialog.get_by_role('button', name='取消', exact=True).click()
        expect(separation_dialog).not_to_be_visible()
        page.evaluate('''async () => {
          const [{ useSettingsStore }, { useBeginnerGuideStore }, { BEGINNER_GUIDE_STEPS }] = await Promise.all([
            import('/src/stores/settings.ts'), import('/src/stores/beginnerGuide.ts'), import('/src/features/onboarding/guide.ts')
          ])
          const step = BEGINNER_GUIDE_STEPS.findIndex(item => item.id === 'inference')
          useSettingsStore().beginnerGuideProgress = { status: 'active', step, stepId: 'inference', parameter: 'tta' }
          useBeginnerGuideStore().start()
        }''')
        demo = page.frame_locator('.tutorial-data-host iframe')
        expect(demo.get_by_role('radio', name='自定义', exact=True)).to_be_checked()
        expect(demo.get_by_role('switch', name='启用 TTA', exact=True)).to_be_visible()
        tta_guide = demo.locator('.parameter-field-guide[data-parameter="tta"]')
        tta_guide.get_by_role('button', name='下一步', exact=True).click()
        expect(demo.locator('.parameter-field-guide[data-parameter="batch_size"]')).to_be_visible()
        checks.append('resuming the beginner guide at TTA displays the control and advances to batch size')

        page.get_by_role('button', name='退出演示', exact=True).click()
        expect(page.locator('.tutorial-data-host iframe')).to_have_count(0)
        page.evaluate("location.hash = '#/results'")
        expect(page.locator('.results-page')).to_be_visible()
        page.evaluate('''async () => {
          const { useTaskStore } = await import('/src/stores/task.ts')
          useTaskStore().tasks = Array.from({ length: 50 }, (_, i) => ({
            id: `result-${i}`, jobId: 'batch', batchIndex: i, status: 'done', model: 'Model A',
            createdAt: i + 1, updatedAt: i + 2, input: `C:/takes/clip-${i}.wav`, output: 'C:/out',
            files: [`${i}.wav`], outputs: [{ stem: 'vocals', path: `C:/out/${i}.wav` }], logs: [],
          }))
        }''')
        search = page.locator('.results-toolbar__search input')
        search.fill('clip-49.wav')
        match = page.locator('.result-detail-card--match')
        expect(match).to_have_count(0)
        search.press('Enter')
        expect(match).to_contain_text('clip-49.wav')
        expect(match).to_be_in_viewport()
        row = page.locator('.result-row__main')
        row.click()
        expect(match).to_have_count(0)
        row.click()
        expect(match).to_be_in_viewport()
        checks.append('confirmed searches and manual expansion bring the matching file into view')

        assert not errors, errors
        (output / 'results.json').write_text(json.dumps({'checks': checks, 'errors': errors}, ensure_ascii=False, indent=2), encoding='utf-8')
        print(json.dumps({'passed': len(checks), 'checks': checks}, ensure_ascii=False, indent=2))
    finally:
        browser.close()
