import { act, render, screen } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../../lib/privateKey', () => ({ noUserDefinedPassword: vi.fn(async () => true) }))

import { useContext } from 'react'
import { NudgeContext, NudgeProvider } from '../../providers/nudge'
import { WalletContext } from '../../providers/wallet'
import { mockWalletContextValue } from '../screens/mocks'

function Probe() {
  const { nudge, nudgeVisible } = useContext(NudgeContext)
  return (
    <div>
      <span data-testid='visible'>{String(nudgeVisible)}</span>
      {nudge}
    </div>
  )
}

const renderNudge = () =>
  render(
    <WalletContext.Provider value={{ ...mockWalletContextValue, balance: 1_000_000 } as never}>
      <NudgeProvider>
        <Probe />
      </NudgeProvider>
    </WalletContext.Provider>,
  )

describe('password nudge', () => {
  beforeEach(() => localStorage.clear())

  it('stays dismissed on the next launch once dismissed', async () => {
    const first = renderNudge()
    await screen.findByText('Protect your wallet with a password')
    expect(screen.getByTestId('visible').textContent).toBe('true')
    const dismiss = screen.getByRole('button', { name: /dismiss|close/i })
    await act(async () => dismiss.click())
    expect(screen.getByTestId('visible').textContent).toBe('false')
    first.unmount()

    renderNudge()
    await act(async () => {})
    expect(screen.getByTestId('visible').textContent).toBe('false')
  })
})
