"""Check fitted timeline stability and scrolling against pnpm dev."""
import argparse

from playwright.sync_api import sync_playwright

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument('--base-url', default='http://localhost:1420')
args = parser.parse_args()

with sync_playwright() as playwright:
    # Playwright normally hides scrollbars; this regression needs them to occupy layout space.
    browser = playwright.chromium.launch(headless=True, ignore_default_args=['--hide-scrollbars'])
    try:
        page = browser.new_page(viewport={'width': 1440, 'height': 900})
        page.add_init_script("""localStorage.setItem('pymss-studio:editor-ui', JSON.stringify({
          assetCollapsed: true, inspectorCollapsed: false, inspectorPanelWidth: 240,
          mixerCollapsed: false, mixerPanelHeight: 467, trackHeaderWidth: 170
        }))""")
        page.goto(args.base_url.rstrip('/') + '/#/editor?projectId=layout', wait_until='networkidle')
        page.locator('.editor-shell').wait_for()
        page.evaluate("""async () => {
          const {createDemoAudio} = await import('/src/features/onboarding/demoData.ts')
          const audio = createDemoAudio()
          const editor = document.querySelector('#app').__vue_app__.config.globalProperties.$pinia._s.get('editor')
          editor.session = {id: 'layout', name: 'Layout', masterVolume: 1, masterPan: 0, ...audio}
        }""")
        scroll = page.locator('.editor-mixer__scroll')
        page.locator('.editor-waveform canvas').first.wait_for()
        result = scroll.evaluate("""async el => {
          await Promise.all(el.closest('.editor-shell').getAnimations().map(animation => animation.finished))
          const errors = [], sizes = new Set(), row = el.querySelector('.track-row')
          const onError = event => { if (event.message.includes('ResizeObserver')) errors.push(event.message) }
          window.addEventListener('error', onError)
          try {
            for (let frame = 0; frame < 50; frame++) {
              await new Promise(requestAnimationFrame)
              sizes.add([el.clientWidth, el.clientHeight, row.offsetHeight].join('/'))
            }
            return {sizes: [...sizes], errors: errors.length, fits: el.scrollHeight === el.clientHeight}
          } finally { window.removeEventListener('error', onError) }
        }""")
        assert len(result['sizes']) == 1 and not result['errors'] and result['fits'], result

        handle = scroll.locator('.track-row__resize').last
        height = int(handle.get_attribute('aria-valuenow'))
        clip = scroll.locator('.track-row').last.locator('.track-wave__clip')
        box = clip.bounding_box()
        x, y = box['x'] + box['width'] - 4, box['y'] + box['height'] - 2
        page.mouse.move(x, y)
        page.mouse.down()
        page.mouse.move(x - 32, y - 8)
        page.mouse.up()
        assert int(handle.get_attribute('aria-valuenow')) == height, 'Trimming a clip resized the track'
        assert abs(clip.bounding_box()['width'] - (box['width'] - 32)) <= 1, 'Clip end did not follow the drag'

        box = handle.bounding_box()
        x, y = box['x'] + 24, box['y'] + box['height'] / 2
        page.mouse.move(x, y)
        page.mouse.down()
        page.mouse.move(x, y - 20)
        page.mouse.up()
        assert int(handle.get_attribute('aria-valuenow')) == height - 20

        # When even minimum-height rows no longer fit, the last track must still be reachable.
        page.set_viewport_size({'width': 1440, 'height': 700})
        below_viewport = '''el => el.querySelector('.track-row:last-of-type').getBoundingClientRect().bottom
          - (el.getBoundingClientRect().top + el.clientHeight)'''
        assert scroll.evaluate(below_viewport) > 1, 'Last track must extend below the viewport before scrolling'
        scroll.hover(position={'x': 40, 'y': 55})
        page.mouse.wheel(0, 600)
        page.wait_for_function('el => el.scrollTop > 0 && el.scrollTop + el.clientHeight >= el.scrollHeight - 1',
                               arg=scroll.element_handle(), timeout=5000)
        assert scroll.evaluate(below_viewport) <= 1, 'Wheel scrolling did not reach the last track'
        print('Stable fitted waveforms, clip trimming, track resizing and wheel scrolling verified.')
    finally:
        browser.close()
