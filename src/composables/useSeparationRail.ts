import { computed, onMounted, onScopeDispose, ref } from 'vue'
import { isTutorialFrame } from '@/features/onboarding/demoContext'

const STORAGE_KEY = 'pymss-studio:separation-output-ratio'
const DIVIDER = 14
// Leave room for a folder header and its members, while allowing a second
// row of stem options in the default layout at 980 × 680.
const MIN_INPUT = 256
const MIN_OUTPUT = 132

export function useSeparationRail() {
  const railRef = ref<HTMLElement | null>(null)
  const outputRef = ref<HTMLElement | null>(null)
  const available = ref(0)
  const outputHeight = ref(0)
  const ratio = ref<number | null>(null)
  const maximum = computed(() => Math.max(MIN_OUTPUT, available.value - MIN_INPUT))
  const clamp = (height: number) => Math.max(MIN_OUTPUT, Math.min(maximum.value, height))
  const railStyle = computed(() => ({
    '--divider-height': `${DIVIDER}px`,
    '--output-min': `${MIN_OUTPUT}px`,
    '--output-max': available.value ? `${maximum.value}px` : undefined,
    '--output-height': ratio.value && available.value ? `${clamp(ratio.value * available.value)}px` : undefined,
  }))

  function save() {
    if (isTutorialFrame()) return
    try {
      if (ratio.value === null) localStorage.removeItem(STORAGE_KEY)
      else localStorage.setItem(STORAGE_KEY, String(ratio.value))
    } catch { /* Keep resizing usable when the WebView blocks local storage. */ }
  }

  let observer: ResizeObserver | undefined
  onMounted(() => {
    if (!isTutorialFrame()) {
      try {
        const saved = Number(localStorage.getItem(STORAGE_KEY))
        if (saved > 0 && saved < 1) ratio.value = saved
      } catch { /* Use the content height when preferences are unavailable. */ }
    }
    const rail = railRef.value!
    const output = outputRef.value!
    observer = new ResizeObserver(() => {
      available.value = rail.clientHeight - DIVIDER
      outputHeight.value = output.offsetHeight
    })
    observer.observe(rail)
    observer.observe(output)
  })
  onScopeDispose(() => observer?.disconnect())

  let drag: { id: number; y: number; height: number; previous: number | null } | null = null
  function reset() {
    drag = null
    ratio.value = null
    save()
  }
  function cancel() {
    if (drag) ratio.value = drag.previous
    drag = null
  }
  function start(event: PointerEvent) {
    if (!event.isPrimary || event.button !== 0 || !available.value) return
    event.preventDefault()
    const handle = event.currentTarget as HTMLElement
    handle.focus({ preventScroll: true })
    handle.setPointerCapture(event.pointerId)
    drag = { id: event.pointerId, y: event.clientY, height: outputRef.value!.offsetHeight, previous: ratio.value }
  }
  function move(event: PointerEvent) {
    if (drag?.id !== event.pointerId) return
    ratio.value = clamp(drag.height + drag.y - event.clientY) / available.value
  }
  function finish(event: PointerEvent) {
    if (drag?.id !== event.pointerId) return
    if (ratio.value !== drag.previous) save()
    drag = null
  }
  function keydown(event: KeyboardEvent) {
    if (!available.value) return
    if (event.key === 'Escape' && drag) {
      event.preventDefault()
      cancel()
      return
    }
    if (drag) return
    const height = outputRef.value!.offsetHeight
    const step = event.shiftKey ? 40 : 12
    switch (event.key) {
      case 'ArrowUp': ratio.value = clamp(height + step) / available.value; break
      case 'ArrowDown': ratio.value = clamp(height - step) / available.value; break
      case 'Home': ratio.value = maximum.value / available.value; break
      case 'End': ratio.value = MIN_OUTPUT / available.value; break
      case 'Enter': event.preventDefault(); reset(); return
      default: return
    }
    event.preventDefault()
    save()
  }
  const dividerEvents = {
    pointerdown: start, pointermove: move, pointerup: finish, pointercancel: cancel,
    lostpointercapture: cancel, dblclick: reset, keydown,
  }
  return { railRef, outputRef, railStyle, dividerEvents, outputHeight, maxOutputHeight: maximum, minOutputHeight: MIN_OUTPUT }
}
