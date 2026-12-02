import { arknoteHRP } from './constants'

export const isArkNote = (input: string): boolean => {
  const regex = new RegExp(`^${arknoteHRP}`, 'i')
  return regex.test(input) && input.length > 55
}

export const arkNoteInUrl = (): string => {
  const win = window as Window & { __ARKADE_LAUNCH__?: { search?: string; hash?: string } }
  const stashedHash = win.__ARKADE_LAUNCH__?.hash ?? ''
  const rawHash = stashedHash || window.location.hash
  let fragment = rawHash.slice(1)
  try {
    fragment = decodeURIComponent(fragment)
  } catch {
    // keep raw fragment if not percent-encoded
  }
  fragment = fragment.replace(/^web\+arkade:\/\//i, '')
  if (isArkNote(fragment)) {
    if (win.__ARKADE_LAUNCH__?.hash) {
      win.__ARKADE_LAUNCH__.hash = ''
      if (!win.__ARKADE_LAUNCH__.search) delete win.__ARKADE_LAUNCH__
    }
    return fragment
  }
  return ''
}
