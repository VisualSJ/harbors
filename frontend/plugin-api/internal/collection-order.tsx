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

export function useCollectionOrder(kind: 'bot' | 'project' | 'session') {
  const t = useT()
  const key = 'harbor.sidebar.' + kind
  const [pins, setPins] = useState(() => readList(key + '.pins'))
  useEffect(() => {
    try {
      localStorage.setItem(key + '.pins', JSON.stringify(pins))
    } catch {
      // Keep the in-memory order when storage is unavailable.
    }
  }, [key, pins])

  function sortRows(rows: ReactElement[]) {
    const rank = (row: ReactElement) => {
      const index = pins.indexOf(String(row.key))
      return index < 0 ? pins.length : index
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
  return { pins, isPinned: (id: string) => pins.includes(id), sortRows, pinItem }
}
