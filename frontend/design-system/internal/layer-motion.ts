import { useLayoutEffect, useRef, type RefObject } from 'react'

type Layer = 'dialog' | 'menu' | 'popover' | 'drawer' | 'sheet'

// Read the same time token that drives the public popup part's CSS transition.
export function popupExitDuration(node: HTMLElement) {
  const time = getComputedStyle(node).getPropertyValue('--motion-fast').trim()
  return (parseFloat(time) || 0) * (time.endsWith('ms') ? 1 : 1000)
}

// A parent can unmount the entire subtree (navigation, access loss, confirmation).
// Keep only the surface and scrim painted during that exit. Never clone the DOM,
// retain a draft, or keep a form, permission callback or focus trap alive.
export function beginLayer(node: Element, kind: Layer) {
  const doc = node.ownerDocument
  const win = doc.defaultView
  const selector = `.hb-layer-exit[data-layer="${kind}"]`
  doc.querySelectorAll(selector).forEach(el => el.remove())
  let bounds: DOMRect | undefined
  function measure() {
    // A controlled popover can lose its React children before the owner's
    // layout cleanup. Its empty padding box is not the departing surface.
    if ((kind === 'menu' || kind === 'popover') && !node.hasChildNodes()) return
    const rect = node.getBoundingClientRect()
    if (rect.width && rect.height) bounds = rect
  }
  // React can detach portal contents before a controlled close reaches the
  // layout effect. Track size changes and the end of the entry transform.
  function observe(reposition?: () => void) {
    const observer = new ResizeObserver(() => {
      reposition?.()
      measure()
    })
    const settled = (event: Event) => {
      if (event.target === node) measure()
    }
    observer.observe(node)
    node.addEventListener('animationend', settled)
    win?.addEventListener('resize', measure)
    return () => {
      observer.disconnect()
      node.removeEventListener('animationend', settled)
      win?.removeEventListener('resize', measure)
    }
  }
  function exit(host?: HTMLDialogElement) {
    // Another dialog may already have claimed the top layer in this commit.
    if (host && !host.isConnected) return
    if (!win || win.matchMedia?.('(prefers-reduced-motion: reduce)').matches ||
        !node.getAnimations || doc.hidden) {
      host?.remove()
      return
    }
    measure()
    if (!bounds) {
      host?.remove()
      return
    }
    const { left, top, width, height } = bounds
    const frame = host ?? doc.createElement('div')
    frame.inert = true
    frame.setAttribute('aria-hidden', 'true')
    frame.className = 'hb-layer-exit'
    frame.dataset.layer = kind
    const surface = frame.appendChild(doc.createElement('div'))
    Object.assign(surface.style, {
      left: left + 'px', top: top + 'px', width: width + 'px', height: height + 'px'
    })
    if (!host) doc.body.appendChild(frame)
    // A nested confirmation exits above its parent dialog. This presentation
    // layer has no focusable descendants and never participates in dismissal.
    if (frame.showPopover) {
      frame.popover = 'manual'
      try {
        frame.showPopover()
      } catch {
        // A disappearing document can no longer enter the top layer.
        frame.remove()
        return
      }
    }
    const remove = () => frame.remove()
    const animation = frame.getAnimations()[0]
    if (animation) void animation.finished.then(remove, remove)
    else remove()
  }
  measure()
  return { measure, observe, exit }
}

export function useDrawerMotion(
  ref: RefObject<HTMLElement | null>,
  open: boolean,
  kind: 'drawer' | 'sheet',
  backdrop?: RefObject<HTMLElement | null>
) {
  const opener = useRef<HTMLElement | null>(null)
  useLayoutEffect(() => {
    const node = ref.current
    if (!node) return
    const scrim = backdrop?.current
    const restore = () => {
      const previous = opener.current
      opener.current = null
      const active = node.ownerDocument.activeElement
      if (previous?.isConnected &&
          (node.contains(active) || active === scrim || active === node.ownerDocument.body)) {
        previous.focus({ preventScroll: true })
      }
    }
    // React restores the pre-commit selection after the previous cleanup.
    // For a mounted drawer move focus in the new layout phase, not before it.
    if (!open) return restore()
    const motion = beginLayer(node, kind)
    const previous = node.ownerDocument.activeElement
    if (previous instanceof HTMLElement && !node.contains(previous)) {
      opener.current = previous
      node.focus({ preventScroll: true })
    }
    return () => {
      // On deletion there won't be a closed layout phase.
      if (node.dataset.state === 'open' && (kind === 'sheet' || node.dataset.overlay)) {
        motion.exit()
        restore()
      }
    }
  }, [open, ref, kind, backdrop])
}
