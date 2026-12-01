import { extractError } from './error'

export function canBrowserShareData(data: ShareData): boolean {
  if (!navigator.share || !navigator.canShare) return false
  return navigator.canShare(data)
}

export async function shareData(data: ShareData) {
  try {
    await navigator.share(data)
  } catch (err) {
    throw `Error sharing data: ${extractError(err)}`
  }
}
