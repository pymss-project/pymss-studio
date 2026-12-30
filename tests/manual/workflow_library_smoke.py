"""Check workflow library previews using in-memory models and workflows."""
import argparse

from playwright.sync_api import expect, sync_playwright


def prepare(page, base_url):
    page.add_init_script("""if (window.top === window) localStorage.setItem('pymss-studio:app-settings', JSON.stringify({
      startupOnboardingSeen:true, beginnerGuideInvitationSeen:true, beginnerGuideProgress:{status:'skipped'},
      locale:'zh-CN', themeMode:'light', themeAccent:'teal', animationsEnabled:false
    }))""")
    page.goto(base_url + '/', wait_until='networkidle', timeout=18000)
    page.evaluate("""async () => {
      const { createDemoRuntime } = await import('/src/features/onboarding/demoRuntime.ts')
      const { useModelStore } = await import('/src/stores/model.ts')
      const { useSettingsStore } = await import('/src/stores/settings.ts')
      const { useWorkflowStore } = await import('/src/stores/workflow.ts')
      const runtime = createDemoRuntime({locale:'zh-CN',themeMode:'light',themeAccent:'teal',platform:'win32',progress:{}})
      window.__TAURI_INTERNALS__ = {
        metadata:{currentWindow:{label:'main'},currentWebview:{label:'main'}},
        transformCallback:runtime.callback, unregisterCallback(){}, runCallback(){},
        async invoke(command,args) {
          if (command === 'load_app_store') return null
          if (command === 'list_editor_projects') return []
          return runtime.invoke(command,args)
        },
      }
      const model=useModelStore(), settings=useSettingsStore()
      settings.defaultFormat='flac'
      model.models=runtime.models
      model.modelsLoaded=true
      const workflow=window.workflow=useWorkflowStore()
      const sample=structuredClone(runtime.workflow)
      delete sample.definition.defaults.output_format
      workflow.workflows=[sample]
      workflow.selectedWorkflowId=sample.id
    }""")


def check_workflows(page):
    page.evaluate("location.hash = '#/workflows'")
    steps = page.locator('.wf-steps')
    expect(steps).to_contain_text('FLAC')
    page.locator('.wf-mode button').last.click()
    expect(page.locator('.workflow-preview__canvas')).to_be_visible()
    page.locator('.wf-mode button').first.click()
    assert page.evaluate('workflow.selectedWorkflow.definition.defaults.output_format === undefined')
    page.evaluate("""async () => {
      const {useSettingsStore} = await import('/src/stores/settings.ts')
      useSettingsStore().modelDir = 'C:/Pymss-Demo/Models'
      const bridge = window.__TAURI_INTERNALS__, invoke = bridge.invoke
      window.downloads = []
      bridge.invoke = async (command, args) => {
        if (command === 'start_model_download') {
          downloads.push([args.payload.model, args.payload.modelDir])
          return {started:true, taskId:args.payload.taskId}
        }
        return invoke(command, args)
      }
      window.original = JSON.parse(JSON.stringify(workflow.selectedWorkflow.definition))
      workflow.selectedWorkflow.definition.defaults.model_dir = 'D:/Alternate'
    }""")
    ready = page.locator('.wf-status--ok')
    missing = page.locator('.wf-model-warning')
    expect(ready).to_have_count(0)
    expect(page.locator('.wf-overview__heading')).to_contain_text('本地文件待核验')
    page.evaluate("workflow.selectedWorkflow.definition.steps[0].model = 'MDX Instrumental'")
    expect(missing).to_have_count(0)
    page.locator('.wf-settings-button').click()
    expect(page.locator('.wf-settings .wf-chip')).to_contain_text('待核验')
    expect(page.locator('.wf-chip__download')).to_have_count(0)
    page.keyboard.press('Escape')
    expect(page.locator('.wf-settings')).not_to_be_visible()
    page.evaluate("""() => {
      const def = workflow.selectedWorkflow.definition
      def.steps.push({...def.steps[0],id:'local',model_dir:'C:/Pymss-Demo/Models'})
    }""")
    expect(missing).to_contain_text('缺少 1 个模型')
    missing.click()
    expect(page.locator('.wf-settings .wf-chip')).to_have_count(2)
    expect(page.locator('.wf-chip__download')).to_have_count(1)
    page.locator('.wf-chip__download').click()
    page.wait_for_function('downloads.length === 1')
    assert page.evaluate('downloads') == [['MDX Instrumental', 'C:/Pymss-Demo/Models']]
    page.keyboard.press('Escape')
    expect(page.locator('.wf-settings')).not_to_be_visible()
    page.evaluate("workflow.selectedWorkflow.definition = original")
    page.evaluate("""async () => {
      const { useModelStore } = await import('/src/stores/model.ts')
      const entry = useModelStore().models[0]
      entry.aliases = ['My Vocals']
      const step = workflow.selectedWorkflow.definition.steps[0]
      delete step.model
      Object.assign(step, {model_type:entry.modelType, model_path:entry.modelPath, config_path:entry.configPath})
    }""")
    expect(ready).to_be_visible()
    expect(page.locator('.workflow-preview__canvas')).not_to_contain_text('未选择模型')
    page.evaluate("workflow.selectedWorkflow.definition.steps[0].config_path = 'D:/Alternate/other.yaml'")
    expect(ready).to_have_count(0)
    expect(missing).to_have_count(0)
    expect(page.locator('.wf-overview__heading')).to_contain_text('本地文件待核验')
    page.evaluate("workflow.selectedWorkflow.definition.steps[0].config_path = 'C:/Pymss-Demo/Models/0.yaml'")
    page.evaluate("""() => {
      const step = workflow.selectedWorkflow.definition.steps[0]
      workflow.selectedWorkflow.definition = {nodes:[
        {id:1,type:'pymss_load_audio'},
        {id:2,type:'pymss_custom_mss_separate', model_path:step.model_path, config_path:step.config_path},
        {id:3,type:'mss_separate',widgets_values:['bs-roformer vocals']},
        {id:4,type:'mss_separate',widgets_values:['MY VOCALS']},
        {id:5,type:'pymss_save_audio'}],links:[]}
    }""")
    expect(ready).to_be_visible()
    expect(missing).to_have_count(0)
    page.locator('.wf-settings-button').click()
    expect(page.locator('.wf-settings .wf-chip')).to_have_count(1)
    page.keyboard.press('Escape')
    expect(page.locator('.wf-settings')).not_to_be_visible()
    page.evaluate("workflow.selectedWorkflow.definition.nodes[1].model_path = 'C:/local/unregistered.ckpt'")
    expect(ready).to_have_count(0)
    expect(missing).to_have_count(0)
    page.evaluate("workflow.selectedWorkflow.definition.nodes[2].widgets_values = ['MDX Instrumental']")
    expect(missing).to_contain_text('缺少 1 个模型')
    missing.click()
    expect(page.locator('.wf-settings .wf-chip--warn')).to_contain_text('MDX Instrumental')
    local = page.locator('.wf-settings .wf-chip', has_text='unregistered.ckpt')
    expect(local).to_contain_text('本地文件待核验')
    expect(local.locator('button')).to_have_count(0)
    page.keyboard.press('Escape')
    expect(page.locator('.wf-settings')).not_to_be_visible()
    page.evaluate("""() => {workflow.selectedWorkflow.definition={nodes:[
      {id:1,type:'pymss_load_audio'}, {id:2,type:'mss_separate', widgets_values:['BS-Roformer Vocals']},
      {id:3,type:'vr_separate',widgets_values:['']},{id:4,type:'pymss_save_audio'}],links:[]}}""")
    expect(steps).to_have_count(0)
    expect(page.locator('.wf-status--ok')).to_have_count(0)
    expect(page.locator('.wf-status--warn')).to_be_visible()


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('--base-url', default='http://localhost:1420')
    args = parser.parse_args()
    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(headless=True)
        try:
            page = browser.new_page(viewport={'width':980,'height':680}, locale='zh-CN')
            page.set_default_timeout(6000)
            errors = []
            page.on('pageerror', lambda error: errors.append(str(error)))
            prepare(page, args.base_url)
            check_workflows(page)
            assert not errors, errors
            print('Workflow library preview checks passed.')
        finally:
            browser.close()
