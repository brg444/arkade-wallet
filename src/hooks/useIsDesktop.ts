import { useSyncExternalStore } from 'react'

/** The width at which the wallet switches to its desktop layout: the sidebar shell in index.css starts here. */
export const DESKTOP_QUERY = '(min-width: 64rem)'

const subscribe = (onChange: () => void) => {
  if (typeof window === 'undefined' || !window.matchMedia) return () => undefined
  const media = window.matchMedia(DESKTOP_QUERY)
  media.addEventListener('change', onChange)
  return () => media.removeEventListener('change', onChange)
}

const read = () =>
  typeof window !== 'undefined' && window.matchMedia ? window.matchMedia(DESKTOP_QUERY).matches : false

/** True while the window is wide enough for the desktop layout. */
export function useIsDesktop(): boolean {
  return useSyncExternalStore(subscribe, read, () => false)
}
