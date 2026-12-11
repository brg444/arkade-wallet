import { isNclTerminalStatus, type NclPositionRecord } from './ncl'

export const NCL_POSITIONS_KEY = 'arkade-ncl-positions-v1'
const MAX_STORED_NCL_POSITIONS = 100

const listeners = new Set<() => void>()

export const subscribeNclPositions = (fn: () => void): (() => void) => {
  listeners.add(fn)
  return () => listeners.delete(fn)
}

const notify = () => {
  for (const fn of listeners) fn()
}

export const loadNclPositions = (): NclPositionRecord[] => {
  if (typeof localStorage === 'undefined') return []
  try {
    const raw = localStorage.getItem(NCL_POSITIONS_KEY)
    if (!raw) return []
    const parsed = JSON.parse(raw) as unknown
    if (!Array.isArray(parsed)) return []
    return parsed
      .filter((item): item is NclPositionRecord =>
        Boolean(item && typeof item === 'object' && typeof (item as NclPositionRecord).id === 'string'),
      )
      .sort((a, b) => b.createdAt - a.createdAt)
  } catch {
    return []
  }
}

const persistNclPositions = (records: NclPositionRecord[]) => {
  if (typeof localStorage === 'undefined') return
  // Evict terminal records first so unresolved positions are never dropped (L-1).
  let trimmed = records
  if (trimmed.length > MAX_STORED_NCL_POSITIONS) {
    const active = trimmed.filter((r) => !isNclTerminalStatus(r.status)).sort((a, b) => b.createdAt - a.createdAt)
    const terminal = trimmed.filter((r) => isNclTerminalStatus(r.status)).sort((a, b) => b.createdAt - a.createdAt)
    const remainingSlots = Math.max(0, MAX_STORED_NCL_POSITIONS - active.length)
    trimmed = [...active, ...terminal.slice(0, remainingSlots)].sort((a, b) => b.createdAt - a.createdAt)
  }
  localStorage.setItem(NCL_POSITIONS_KEY, JSON.stringify(trimmed))
  notify()
}

/**
 * Upsert an NCL position record while preventing terminal states (`exited`, `redeemed`, `cancelled`)
 * from regressing back to in-flight states.
 */
export const saveNclPosition = (record: NclPositionRecord): NclPositionRecord => {
  const current = loadNclPositions()
  const idx = current.findIndex((item) => item.id === record.id)
  if (idx >= 0) {
    const existing = current[idx]!
    const next: NclPositionRecord =
      isNclTerminalStatus(existing.status) && !isNclTerminalStatus(record.status)
        ? { ...record, status: existing.status, updatedAt: Math.max(existing.updatedAt, record.updatedAt) }
        : { ...existing, ...record, updatedAt: Math.max(existing.updatedAt, record.updatedAt) }
    const updated = [...current]
    updated[idx] = next
    persistNclPositions(updated)
    return next
  }
  persistNclPositions([record, ...current])
  return record
}

export const clearNclPositions = (): void => {
  if (typeof localStorage === 'undefined') return
  localStorage.removeItem(NCL_POSITIONS_KEY)
  notify()
}
