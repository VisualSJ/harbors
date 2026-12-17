import { useState } from 'react'

// Place next to the column. The parent owns the width so drawers can ignore it on small screens.
export function ColumnResize({ name, label, min, max, initial }: {
  name: string; label: string; min: number; max: number; initial: number
}) {
  const key = 'harbor.width.' + name
  const clamp = (n: number) => Math.min(max, Math.max(min, Math.round(n)))
  const [width, setWidth] = useState(() => clamp(Number(localStorage.getItem(key)) || initial))
  function resize(n: number) {
    setWidth(clamp(n))
    localStorage.setItem(key, String(clamp(n)))
  }
  return <div className="hb-column-resize" role="separator" aria-orientation="vertical"
    aria-label={label} tabIndex={0} aria-valuenow={width} aria-valuemin={min} aria-valuemax={max}
    ref={el => { el?.parentElement?.style.setProperty('--' + name + '-width', width + 'px') }}
    onPointerDown={e => { e.preventDefault(); e.currentTarget.setPointerCapture(e.pointerId) }}
    onPointerMove={e => {
      if (!e.currentTarget.hasPointerCapture(e.pointerId)) return
      const left = e.currentTarget.previousElementSibling!.getBoundingClientRect().left
      resize(e.clientX - left)
    }}
    onDoubleClick={() => resize(initial)}
    onKeyDown={e => {
      if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return
      e.preventDefault()
      resize(width + (e.key === 'ArrowLeft' ? -12 : 12))
    }} />
}
