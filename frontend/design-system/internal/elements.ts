import '@itharbors/ui-primitives'
import { bindRovingFocus } from '@itharbors/ui-primitives/behaviors/controls'
import type {} from '@itharbors/ui-primitives/jsx'

// Selection follows keyboard movement. Mounting or merely focusing must never write a preference.
export function connectRadioGroup(group: HTMLDivElement | null) {
  if (!group) return
  const binding = bindRovingFocus(group)
  const select = (event: KeyboardEvent) => {
    if (!event.defaultPrevented || !['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return
    const option = group.ownerDocument.activeElement
    if (option instanceof HTMLButtonElement && option.parentElement === group &&
        option.getAttribute('aria-checked') === 'false') option.click()
  }
  group.addEventListener('keydown', select)
  return () => {
    group.removeEventListener('keydown', select)
    binding.dispose()
  }
}
