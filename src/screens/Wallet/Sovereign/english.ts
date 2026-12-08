import { useCallback } from 'react'
import { translate } from '../../../lib/i18n'
import { Language } from '../../../lib/types'

/**
 * Options ships in English only, whatever language the wallet is set to: its
 * strings live in the English dictionary alone, and dates read in English too.
 */
export function useOptionsTranslation() {
  const t = useCallback(
    (key: string, params?: Record<string, string | number>) => translate(Language.English, key, params),
    [],
  )
  return { language: Language.English, t }
}
