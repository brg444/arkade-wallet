import { useSyncExternalStore } from 'react'

/** Earn and Protect are one screen shown two ways; the sidebar and Home pick which one opens. */
export type EarnProtectTab = 'earn' | 'protect'

let current: EarnProtectTab = 'earn'
const listeners = new Set<() => void>()

export function setEarnProtectTab(tab: EarnProtectTab): void {
  if (tab === current) return
  current = tab
  for (const listener of listeners) listener()
}

export function getEarnProtectTab(): EarnProtectTab {
  return current
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

/** Which of Earn and Protect is showing, shared by the screen, the sidebar and Home. */
export function useEarnProtectTab(): EarnProtectTab {
  return useSyncExternalStore(subscribe, getEarnProtectTab, getEarnProtectTab)
}
