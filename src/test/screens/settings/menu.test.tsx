import { render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import Settings from '../../../screens/Settings/Index'
import { SettingsOptions } from '../../../lib/types'
import SettingsMenu from '../../../screens/Settings/Menu'
import { OptionsContext } from '../../../providers/options'
import { mockOptionsContextValue } from '../mocks'

function renderSettingsMenu() {
  return render(
    <OptionsContext.Provider value={mockOptionsContextValue as any}>
      <SettingsMenu />
    </OptionsContext.Provider>,
  )
}

describe('Settings menu', () => {
  it('orders settings by product priority instead of alphabetically', () => {
    renderSettingsMenu()

    const orderedOptions = [
      'Display',
      'Notifications',
      'Notes',
      'About',
      'Support',
      'Advanced',
      'Backup',
      'Lock',
      'Reset wallet',
    ].map((label) => screen.getByText(label))

    for (let index = 0; index < orderedOptions.length - 1; index++) {
      expect(
        orderedOptions[index].compareDocumentPosition(orderedOptions[index + 1]) & Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy()
    }
  })
})

describe('Settings on a desktop window', () => {
  const realMatchMedia = window.matchMedia

  beforeEach(() => {
    window.matchMedia = vi.fn().mockImplementation((query: string) => ({
      matches: query === '(min-width: 64rem)',
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })) as unknown as typeof window.matchMedia
  })

  afterEach(() => {
    window.matchMedia = realMatchMedia
  })

  const renderSettings = (option: SettingsOptions) =>
    render(
      <OptionsContext.Provider value={{ ...mockOptionsContextValue, option } as any}>
        <Settings />
      </OptionsContext.Provider>,
    )

  it('keeps the menu beside Display until another setting is picked', () => {
    renderSettings(SettingsOptions.Menu)
    expect(screen.getByTestId('settings-desk')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Display' })).toHaveAttribute('aria-current', 'page')
    expect(screen.getByText('Theme')).toBeInTheDocument()
  })

  it('marks the menu row a nested setting belongs to', () => {
    renderSettings(SettingsOptions.Theme)
    expect(screen.getByRole('button', { name: 'Display' })).toHaveAttribute('aria-current', 'page')
  })

  it('gives Contacts its own page rather than the menu', () => {
    renderSettings(SettingsOptions.Contacts)
    expect(screen.queryByTestId('settings-desk')).not.toBeInTheDocument()
    expect(screen.getByTestId('contacts-desk')).toBeInTheDocument()
  })
})
