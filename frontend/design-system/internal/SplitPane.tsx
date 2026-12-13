import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type PointerEvent,
  type ReactNode
} from 'react'
import { useT } from './i18n.js'

export interface SplitPaneProps {
  readonly direction?: 'horizontal' | 'vertical'
  readonly initialRatio?: number
  readonly minRatio?: number
  readonly maxRatio?: number
  readonly primary: ReactNode
  readonly secondary: ReactNode
  readonly className?: string
}

export function SplitPane({
  direction = 'horizontal',
  initialRatio = 0.5,
  minRatio = 0.15,
  maxRatio = 0.85,
  primary,
  secondary,
  className = ''
}: SplitPaneProps) {
  const t = useT()
  const containerRef = useRef<HTMLDivElement | null>(null)
  const [ratio, setRatio] = useState(initialRatio)
  const [dragging, setDragging] = useState(false)

  const clamp = useCallback(
    (value: number) => Math.min(maxRatio, Math.max(minRatio, value)),
    [maxRatio, minRatio]
  )

  const handlePointerDown = useCallback((event: PointerEvent<HTMLDivElement>) => {
    event.preventDefault()
    setDragging(true)
  }, [])

  const handleDoubleClick = useCallback(() => {
    setRatio(clamp(initialRatio))
  }, [clamp, initialRatio])

  const handleKeyDown = useCallback(
    (event: KeyboardEvent<HTMLDivElement>) => {
      const step = 0.04
      if (direction === 'horizontal') {
        if (event.key === 'ArrowLeft') {
          event.preventDefault()
          setRatio((prev) => clamp(prev - step))
        } else if (event.key === 'ArrowRight') {
          event.preventDefault()
          setRatio((prev) => clamp(prev + step))
        }
      } else {
        if (event.key === 'ArrowUp') {
          event.preventDefault()
          setRatio((prev) => clamp(prev - step))
        } else if (event.key === 'ArrowDown') {
          event.preventDefault()
          setRatio((prev) => clamp(prev + step))
        }
      }
    },
    [clamp, direction]
  )

  useEffect(() => {
    if (!dragging) return

    const handlePointerMove = (event: globalThis.PointerEvent) => {
      const container = containerRef.current
      if (!container) return
      const rect = container.getBoundingClientRect()
      if (direction === 'horizontal' && rect.width > 0) {
        setRatio(clamp((event.clientX - rect.left) / rect.width))
      } else if (direction === 'vertical' && rect.height > 0) {
        setRatio(clamp((event.clientY - rect.top) / rect.height))
      }
    }

    const handlePointerUp = () => {
      setDragging(false)
    }

    window.addEventListener('pointermove', handlePointerMove)
    window.addEventListener('pointerup', handlePointerUp)
    window.addEventListener('pointercancel', handlePointerUp)
    return () => {
      window.removeEventListener('pointermove', handlePointerMove)
      window.removeEventListener('pointerup', handlePointerUp)
      window.removeEventListener('pointercancel', handlePointerUp)
    }
  }, [clamp, direction, dragging])

  const primaryPct = `${(ratio * 100).toFixed(2)}%`
  const secondaryPct = `${((1 - ratio) * 100).toFixed(2)}%`

  return (
    <div
      ref={containerRef}
      className={`hb-split hb-split--${direction}${className ? ` ${className}` : ''}`}
    >
      <div className="hb-split__pane" style={{ flexBasis: primaryPct, flexGrow: 0, flexShrink: 0 }}>
        {primary}
      </div>
      <div
        role="separator"
        tabIndex={0}
        aria-orientation={direction === 'horizontal' ? 'vertical' : 'horizontal'}
        aria-valuenow={Math.round(ratio * 100)}
        aria-valuemin={Math.round(minRatio * 100)}
        aria-valuemax={Math.round(maxRatio * 100)}
        title={t('splitPane.resizeHint')}
        className={`hb-split__divider${dragging ? ' hb-split__divider--dragging' : ''}`}
        onPointerDown={handlePointerDown}
        onDoubleClick={handleDoubleClick}
        onKeyDown={handleKeyDown}
      />
      <div className="hb-split__pane" style={{ flexBasis: secondaryPct, flexGrow: 1, flexShrink: 1 }}>
        {secondary}
      </div>
    </div>
  )
}
