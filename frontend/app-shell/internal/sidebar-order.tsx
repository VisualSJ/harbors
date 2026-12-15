import { useEffect, useState, type ReactElement } from 'react'
import { PinIcon, PinOffIcon, useT, type DropdownMenuItemSpec } from '../../design-system/index.js'

function readList(key: string): string[] {
  try {
    const value = JSON.parse(localStorage.getItem(key) ?? '[]')
    return Array.isArray(value) ? value.filter((id) => typeof id === 'string') : []
  } catch {
    return []
  }
}

export function useSidebarOrder(kind: 'bot' | 'project', selected?: string | null) {
  const t = useT()
  const key = 'harbor.sidebar.' + kind
  const [pins, setPins] = useState(() => readList(key + '.pins'))
  const [recent, setRecent] = useState(() => readList(key + '.recent'))
  useEffect(() => {
    if (!selected) return
    setRecent((previous) =>
      previous[0] === selected
        ? previous
        : [selected, ...previous.filter((id) => id !== selected)].slice(0, 100)
    )
  }, [selected])
  useEffect(() => {
    localStorage.setItem(key + '.pins', JSON.stringify(pins))
    localStorage.setItem(key + '.recent', JSON.stringify(recent))
  }, [key, pins, recent])

  const order = [...pins, ...recent.filter((id) => !pins.includes(id))]
  function sortRows(rows: ReactElement[]) {
    const rank = (row: ReactElement) => {
      const index = order.indexOf(String(row.key))
      return index < 0 ? order.length : index
    }
    return rows.sort((a, b) => rank(a) - rank(b))
  }
  function pinItem(id: string): DropdownMenuItemSpec {
    const pinned = pins.includes(id)
    const Icon = pinned ? PinOffIcon : PinIcon
    return {
      id: pinned ? 'unpin' : 'pin',
      label: t(pinned ? 'sidebar.unpin' : 'sidebar.pin'),
      icon: <Icon size={14} aria-hidden />,
      onSelect: () => setPins(pinned ? pins.filter((item) => item !== id) : [id, ...pins])
    }
  }
  return { sortRows, pinItem }
}
