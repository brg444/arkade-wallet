/**
 * In the installed app, iOS sometimes stops the web view short of the bottom of the screen (seen on
 * iOS 26: the page ends well above the home indicator) while still reporting the home indicator's
 * bottom inset. Footers and drawers then add that inset on top of a gap that is already there and
 * float far off the edge. When the window is clearly shorter than the screen, the home indicator is
 * outside the page, so the bottom inset is dropped.
 */
const SHORT_BY_PX = 24

const standalone = () =>
  window.matchMedia?.('(display-mode: standalone)').matches ||
  (navigator as Navigator & { standalone?: boolean }).standalone === true

function sync() {
  const root = document.documentElement
  if (!standalone()) {
    root.style.removeProperty('--safe-bottom')
    return
  }
  const screenHeight = Math.max(window.screen.height, window.screen.width)
  const portrait = window.innerHeight >= window.innerWidth
  const short = portrait && screenHeight - window.innerHeight >= SHORT_BY_PX
  if (short) root.style.setProperty('--safe-bottom', '0px')
  else root.style.removeProperty('--safe-bottom')
}

export function watchViewportInset() {
  if (typeof window === 'undefined') return
  sync()
  window.addEventListener('resize', sync)
  window.addEventListener('orientationchange', sync)
  window.visualViewport?.addEventListener('resize', sync)
}
