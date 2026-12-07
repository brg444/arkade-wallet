import { useEffect, useRef, type ReactNode } from 'react'
import { createPortal } from 'react-dom'

interface DesktopSidePanelProps {
  children: ReactNode
  onClose: () => void
  label: string
  testId?: string
}

/**
 * A detail a desktop page opens beside itself (a prediction, an options position): the same panel
 * Send and Receive use, over the page that opened it, which stays on screen. Escape and the scrim
 * close it. It marks itself a modal layer so the app's own Escape does not also leave the page.
 */
export default function DesktopSidePanel({ children, onClose, label, testId }: DesktopSidePanelProps) {
  const panel = useRef<HTMLDivElement | null>(null)
  const close = useRef(onClose)
  close.current = onClose

  useEffect(() => {
    panel.current?.focus()
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return
      // a sheet or dialog opened from the panel closes first
      if (document.querySelector("[data-slot='drawer-content'], [data-slot='alert-dialog-content']")) return
      close.current()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  if (typeof document === 'undefined') return null
  // inside the app's page, beside the shell, so the panel's own layout rules apply
  const host = document.querySelector<HTMLElement>('[data-testid="app"]') ?? document.body

  return createPortal(
    <>
      <div className='desktop-panel-scrim' aria-hidden='true' onClick={() => close.current()} />
      <div
        ref={panel}
        className='desktop-panel desktop-panel--detail'
        role='dialog'
        aria-modal='true'
        aria-label={label}
        tabIndex={-1}
        data-modal-layer=''
        data-testid={testId}
      >
        <div className='desktop-panel__page'>{children}</div>
      </div>
    </>,
    host,
  )
}
