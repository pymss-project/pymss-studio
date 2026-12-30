"""Compare sidebar transitions with Models and ensure the tool iframe survives navigation."""
import argparse

from playwright.sync_api import expect, sync_playwright


def prepare(page, base_url):
    page.add_init_script("""if (window.top === window) localStorage.setItem('pymss-studio:app-settings', JSON.stringify({
      startupOnboardingSeen:true, beginnerGuideInvitationSeen:true, beginnerGuideProgress:{status:'skipped'},
      locale:'zh-CN', animationsEnabled:true
    }))""")
    tool = """<input><script>
      parent.postMessage({jsonrpc:'2.0', method:'pymss.ready'}, '*')
      parent.postMessage({jsonrpc:'2.0', method:'pymss.resize', params:{height:200}}, '*')
    </script>"""
    page.route('**/local-tool/**', lambda route: route.fulfill(content_type='text/html', body=tool))
    page.goto(base_url + '/', wait_until='networkidle', timeout=18000)
    page.evaluate("""async () => {
      const {createDemoRuntime} = await import('/src/features/onboarding/demoRuntime.ts')
      const runtime = createDemoRuntime({locale:'zh-CN', themeMode:'light', themeAccent:'teal', platform:'win32', progress:{}})
      window.__TAURI_INTERNALS__ = {
        metadata:{currentWindow:{label:'main'},currentWebview:{label:'main'}},
        transformCallback:runtime.callback, unregisterCallback(){}, runCallback(){},
        convertFileSrc:()=>location.origin+'/local-tool', invoke:runtime.invoke,
      }
      const main = document.querySelector('#main-content')
      window.phases = []
      window.overlap = false
      main.addEventListener('transitionrun', event => {
        if (event.propertyName !== 'opacity' || event.target.parentElement !== main) return
        const css = getComputedStyle(event.target)
        if ([...main.children].filter(child => child.getClientRects().length).length > 1) overlap = true
        phases.push([event.target.classList.contains('page-enter-active') ? 'enter' : 'leave',
          css.transitionDuration, css.transitionTimingFunction])
      })
    }""")


def switch(page, path, selector):
    page.evaluate('phases.length = 0')
    page.locator(f'.side-nav a[href="#/{path}"]').click()
    expect(page.locator(selector)).to_be_visible()
    page.wait_for_function("!document.querySelector('#main-content .page-enter-active, #main-content .page-leave-active')")
    return page.evaluate('phases')


def check(page):
    reference = switch(page, 'models', '.page--models')
    assert [row[0] for row in reference] == ['leave', 'enter'], reference
    print('Models', reference)
    field = page.frame_locator('.audio-tool-panel iframe').locator('input')
    for visit in range(2):
        assert switch(page, 'plugins', '.plugins-page') == reference
        assert switch(page, 'tools', '.tools-page') == reference
        if visit == 0:
            field.fill('keep')
        expect(field).to_have_value('keep')
    assert switch(page, 'models', '.page--models') == reference

    # Change the destination before Models finishes leaving for Tools.
    page.evaluate("""async () => {
      const router = document.querySelector('#app').__vue_app__.config.globalProperties.$router
      await router.push('/tools')
      await router.push('/plugins')
    }""")
    expect(page.locator('.plugins-page')).to_be_visible()
    page.wait_for_function("!document.querySelector('#main-content .page-enter-active, #main-content .page-leave-active')")
    assert not page.evaluate('overlap')
    page.emulate_media(reduced_motion='reduce')
    assert not switch(page, 'tools', '.tools-page')
    assert not switch(page, 'models', '.page--models')
    page.emulate_media(reduced_motion='no-preference')
    page.evaluate("""async () => {
      const {useSettingsStore} = await import('/src/stores/settings.ts')
      useSettingsStore().animationsEnabled = false
    }""")
    assert not switch(page, 'tools', '.tools-page')
    assert not switch(page, 'plugins', '.plugins-page')


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('--base-url', default='http://localhost:1420')
    args = parser.parse_args()
    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(headless=True)
        try:
            page = browser.new_page(viewport={'width': 1234, 'height': 844})
            page.set_default_timeout(6000)
            errors = []
            page.on('pageerror', lambda error: errors.append(str(error)))
            prepare(page, args.base_url)
            check(page)
            assert not errors, errors
            print('Page transitions, iframe continuity and disabled animations passed.')
        finally:
            browser.close()
