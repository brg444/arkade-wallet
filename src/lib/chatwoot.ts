import { fromRuntimeEnv } from './constants'
import { getLocale } from './language'
import { Language } from './types'

// from https://www.chatwoot.com/hc/user-guide/articles/1677695546-languages-supported-in-chatwoot
const ChatwootSupportedLocales = [
  'ar',
  'ca',
  'cs',
  'da',
  'de',
  'el',
  'en',
  'es',
  'fa',
  'fi',
  'fr',
  'hu',
  'id',
  'it',
  'ja',
  'ko',
  'lv',
  'ml',
  'nl',
  'no',
  'pl',
  'pt',
  'pt-BR',
  'ro',
  'ru',
  'sk',
  'sv',
  'ta',
  'th',
  'tr',
  'uk',
  'vi',
  'zh-CN',
  'zh-TW',
]

export interface ChatwootVars {
  websiteToken: string
  baseUrl: string
}

export const getChatwootVars = (): ChatwootVars => {
  return {
    websiteToken: fromRuntimeEnv(import.meta.env.VITE_CHATWOOT_WEBSITE_TOKEN) ?? '',
    baseUrl: fromRuntimeEnv(import.meta.env.VITE_CHATWOOT_BASE_URL) ?? '',
  }
}

export const hasChatwootVars = (): boolean => {
  const { websiteToken, baseUrl } = getChatwootVars()
  return Boolean(websiteToken && baseUrl)
}

export interface ChatwootSettings {
  hideMessageBubble: boolean
  position: 'left' | 'right'
  darkMode: 'auto' | 'light'
  locale: string
}

export const getChatwootLocale = (language: Language): string => {
  const locale = getLocale(language)
  return ChatwootSupportedLocales.includes(locale) ? locale : 'en'
}

export const getChatwootSettings = (locale = 'en'): ChatwootSettings => {
  return {
    hideMessageBubble: false,
    position: 'right',
    darkMode: 'auto',
    locale,
  }
}

/**
 * Builds the hosted Chatwoot widget URL for a cross-origin sandboxed iframe.
 * Never injects third-party JavaScript into the wallet's own origin.
 */
export const getChatwootWidgetUrl = (vars: ChatwootVars, locale = 'en'): string | null => {
  if (!vars.websiteToken || !vars.baseUrl) return null
  try {
    const parsed = new URL(vars.baseUrl)
    const isLocalhost = parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1'
    if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && isLocalhost)) return null
    const base = `${parsed.origin}${parsed.pathname.replace(/\/+$/, '')}`
    const params = new URLSearchParams({
      website_token: vars.websiteToken,
      locale,
    })
    return `${base}/widget?${params.toString()}`
  } catch {
    return null
  }
}
