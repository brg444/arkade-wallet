import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import AppDfx from '../../../screens/Apps/Dfx/Index'
import NewPassword from '../../../components/NewPassword'
import { WalletContext } from '../../../providers/wallet'
import { mockSvcWallet, mockWalletContextValue } from '../mocks'

vi.mock('../../../lib/operator', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../lib/operator')>()),
  getReceivingAddresses: vi.fn().mockResolvedValue({
    offchainAddr: 'ark1qdfxconsenttestaddress00000000000000000',
    boardingAddr: 'bc1qboarding',
  }),
}))

describe('DFX consent before signing ownership statement (#46)', () => {
  it('requires explicit confirmation before calling identity.signMessage or mounting the iframe', async () => {
    const signMessage = vi.fn().mockResolvedValue(new Uint8Array(64).fill(0xab))
    render(
      <WalletContext.Provider
        value={{
          ...mockWalletContextValue,
          svcWallet: { ...mockSvcWallet, identity: { ...mockSvcWallet.identity, signMessage } } as never,
        }}
      >
        <AppDfx />
      </WalletContext.Provider>,
    )

    const confirmBtn = await screen.findByTestId('dfx-confirm-btn')
    expect(signMessage).not.toHaveBeenCalled()
    expect(screen.queryByTitle('DFX')).not.toBeInTheDocument()

    fireEvent.click(confirmBtn)

    await waitFor(() => expect(signMessage).toHaveBeenCalledTimes(1))
    const iframe = await screen.findByTitle('DFX')
    expect(iframe.getAttribute('src')).toContain('https://app.dfx.swiss/buy/')
    expect(iframe.getAttribute('allow')).toBe('clipboard-write')
  })
})

describe('NewPassword minimum strength enforcement (#20)', () => {
  it('blocks non-empty passwords shorter than 8 characters while keeping empty passwordless option', () => {
    const onNewPassword = vi.fn()
    const setLabel = vi.fn()
    const { container } = render(<NewPassword onNewPassword={onNewPassword} setLabel={setLabel} />)
    const inputs = container.querySelectorAll('input')
    const [passInput, confirmInput] = [inputs[0], inputs[1]]

    fireEvent.change(passInput, { target: { value: 'short77' } })
    fireEvent.change(confirmInput, { target: { value: 'short77' } })
    expect(onNewPassword).toHaveBeenLastCalledWith(null)

    fireEvent.change(passInput, { target: { value: 'longenough8' } })
    fireEvent.change(confirmInput, { target: { value: 'longenough8' } })
    expect(onNewPassword).toHaveBeenLastCalledWith('longenough8')
  })
})
