/**
 * In the installed app, iOS sometimes stops the web view short of the bottom of the screen (seen on
 * iOS 26 with the black-translucent status bar: the page runs under the status bar and ends a
 * status bar's height above the bottom) while still reporting the home indicator's bottom inset.
 * Footers and drawers then add that inset on top of a gap that is already there and float far off
 * the edge, so in that state the bottom inset is dropped.
 *
 * The page being shorter than the screen is not enough to tell: with the solid status bar the page
 * starts below it and runs to the bottom edge, so it is shorter by the status bar's height while the
 * home indicator still sits over it. Only a page that runs under the status bar (top inset above 0)
 * can end above the bottom edge.
 */
const SHORT_BY_PX = 24

const standalone = () =>
  window.matchMedia?.('(display-mode: standalone)').matches ||
  (navigator as Navigator & { standalone?: boolean }).standalone === true

function topInset(): number {
  if (!document.body) return 0
  const probe = document.createElement('div')
  probe.style.cssText =
    'position:fixed;top:0;left:0;visibility:hidden;pointer-events:none;padding-top:env(safe-area-inset-top,0px)'
  document.body.appendChild(probe)
  const inset = parseFloat(getComputedStyle(probe).paddingTop) || 0
  probe.remove()
  return inset
}

function sync() {
  const root = document.documentElement
  if (!standalone()) {
    root.style.removeProperty('--safe-bottom')
    return
  }
  const screenHeight = Math.max(window.screen.height, window.screen.width)
  const portrait = window.innerHeight >= window.innerWidth
  const short = portrait && screenHeight - window.innerHeight >= SHORT_BY_PX && topInset() > 0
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
