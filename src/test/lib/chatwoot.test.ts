import { describe, expect, it } from 'vitest'
import { Language } from '../../lib/types'
import { getChatwootLocale, getChatwootSettings, getChatwootWidgetUrl } from '../../lib/chatwoot'

describe('chatwoot localization', () => {
  it('maps the active language to the Chatwoot widget locale', () => {
    Object.values(Language).forEach((lang) => {
      expect(getChatwootLocale(lang)).toBe(lang)
    })
  })

  it('applies the locale to the widget settings', () => {
    Object.values(Language).forEach((lang) => {
      expect(getChatwootSettings(getChatwootLocale(lang)).locale).toBe(getChatwootLocale(lang))
    })
    expect(getChatwootSettings().locale).toBe('en')
  })

  it('builds a cross-origin widget iframe URL and rejects non-https URLs', () => {
    expect(getChatwootWidgetUrl({ baseUrl: 'https://app.chatwoot.com/', websiteToken: 'tok_123' }, 'es')).toBe(
      'https://app.chatwoot.com/widget?website_token=tok_123&locale=es',
    )
    expect(getChatwootWidgetUrl({ baseUrl: 'http://app.chatwoot.com', websiteToken: 'tok_123' }, 'en')).toBeNull()
    expect(getChatwootWidgetUrl({ baseUrl: 'javascript:alert(1)', websiteToken: 'tok_123' }, 'en')).toBeNull()
    expect(getChatwootWidgetUrl({ baseUrl: '', websiteToken: 'tok_123' }, 'en')).toBeNull()
  })
})
