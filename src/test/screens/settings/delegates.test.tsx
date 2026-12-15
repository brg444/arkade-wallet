import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import Delegates from '../../../screens/Settings/Delegates'
import { ConfigContext } from '../../../providers/config'
import { mockOperatorContextValue, mockConfigContextValue } from '../mocks'
import { OperatorContext } from '../../../providers/operator'
import createFetchMock from 'vitest-fetch-mock'
import { getDelegateUrlForNetwork } from '../../../lib/constants'
import { ToastProvider } from '../../../components/Toast'
import { copyToClipboard } from '../../../lib/clipboard'

vi.mock('../../../lib/clipboard', () => ({ copyToClipboard: vi.fn() }))

let fetchMocker: ReturnType<typeof createFetchMock>
let mockDelegatesOperatorContextValue = { ...mockOperatorContextValue }

const getMockConfigWithDelegate = (bool: boolean) => ({
  ...mockConfigContextValue,
  config: { ...mockConfigContextValue.config, delegate: bool },
})

describe('Delegates screen', () => {
  // We need values to match due to heavy delegator validation in the Delegates screen.
  beforeEach(() => {
    mockDelegatesOperatorContextValue.operatorInfo.signerPubkey =
      '02e35799157be4b37565bb5afe4d04e6a0fa0a4b6a4f4e48b0d904685d253cdbdb'

    fetchMocker = createFetchMock(vi)
    fetchMocker.enableMocks()
    fetchMocker.mockResponse(
      JSON.stringify({
        fee: '0',
        name: 'Arkade Default',
        pubkey: '03bab0ac7577f83c5f08a616513e738fee0e45e1cda229880287d8659af3452f10',
        delegatorAddress:
          'tark1qr340xg400jtxat9hdd0ungyu6s05zjtdf85uj9smyzxshf98nda' +
          'kuvt95jprxrtpqarxd7seg9sh0n8lxh90rtg7e6hsfd9krel4cqutg9cgm',
        url: getDelegateUrlForNetwork(mockOperatorContextValue.operatorInfo.network as any),
      }),
    )
  })

  afterEach(() => {
    fetchMocker.disableMocks()
  })

  it('renders the delegate card when toggle is on', async () => {
    render(
      <OperatorContext.Provider value={mockDelegatesOperatorContextValue as any}>
        <ConfigContext.Provider value={getMockConfigWithDelegate(true) as any}>
          <Delegates />
        </ConfigContext.Provider>
      </OperatorContext.Provider>,
    )
    expect(screen.getByText('Delegates')).toBeInTheDocument()
    expect(screen.getByText('Learn more')).toBeInTheDocument()
    expect(screen.getByText('What is a Delegate?')).toBeInTheDocument()
    expect(screen.getByText('Use default Arkade delegate')).toBeInTheDocument()
    expect(screen.getByText(/Delegates can only renew your VTXOs/)).toBeInTheDocument()
    expect(screen.getByText('The wallet will reload to apply the change.')).toBeInTheDocument()
    expect(screen.getByTestId('toggle-delegates').getAttribute('data-checked')).toBe('true')
    expect(screen.getByTestId('delegate-card')).toBeInTheDocument()
    expect(screen.getByText('Arkade Default')).toBeInTheDocument()
    expect(screen.getByText('fee: 0 sats')).toBeInTheDocument()
    expect(screen.getByText('address:')).toBeInTheDocument()
    expect(screen.getByText('pubkey:')).toBeInTheDocument()
    await waitFor(() => expect(screen.getByText('Active')).toBeInTheDocument())
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(fetchMocker).toHaveBeenCalledTimes(1)
  })

  it('renders warning when delegate is not found for the network', () => {
    const mockOperatorContextValueWithUnknownNetwork = {
      ...mockDelegatesOperatorContextValue,
      operatorInfo: {
        ...mockDelegatesOperatorContextValue.operatorInfo,
        network: 'unknown' as any,
      },
    }

    render(
      <OperatorContext.Provider value={mockOperatorContextValueWithUnknownNetwork as any}>
        <ConfigContext.Provider value={getMockConfigWithDelegate(true) as any}>
          <Delegates />
        </ConfigContext.Provider>
      </OperatorContext.Provider>,
    )

    expect(screen.getByText('Delegates')).toBeInTheDocument()
    expect(screen.getByText('Learn more')).toBeInTheDocument()
    expect(screen.getByText('What is a Delegate?')).toBeInTheDocument()
    expect(screen.getByText('No delegate found for this network.')).toBeInTheDocument()
    expect(() => screen.getByTestId('delegate-card')).toThrow()
  })

  describe('copy feedback', () => {
    const rows = [
      ['address', /^address:/, expect.stringMatching(/^tark1/)],
      ['pubkey', /^pubkey:/, '03bab0ac7577f83c5f08a616513e738fee0e45e1cda229880287d8659af3452f10'],
      ['fee', /^fee:/, '0'],
    ] as const

    const renderCard = async () => {
      render(
        <OperatorContext.Provider value={mockDelegatesOperatorContextValue as any}>
          <ConfigContext.Provider value={getMockConfigWithDelegate(true) as any}>
            <ToastProvider>
              <Delegates />
            </ToastProvider>
          </ConfigContext.Provider>
        </OperatorContext.Provider>,
      )
      await screen.findByText('Arkade Default')
    }

    beforeEach(() => {
      vi.mocked(copyToClipboard).mockReset()
    })

    it.each(rows)('confirms the %s copy when the write lands', async (_, row, value) => {
      vi.mocked(copyToClipboard).mockResolvedValue(true)
      await renderCard()

      fireEvent.click(screen.getByText(row))

      expect(await screen.findByText('Copied to clipboard')).toBeInTheDocument()
      expect(copyToClipboard).toHaveBeenCalledWith(value)
      expect(screen.queryByText('Failed to copy')).not.toBeInTheDocument()
    })

    it.each(rows)('reports the %s copy failure instead of claiming success', async (_, row, value) => {
      vi.mocked(copyToClipboard).mockResolvedValue(false)
      await renderCard()

      fireEvent.click(screen.getByText(row))

      expect(await screen.findByText('Failed to copy')).toBeInTheDocument()
      expect(copyToClipboard).toHaveBeenCalledWith(value)
      expect(screen.queryByText('Copied to clipboard')).not.toBeInTheDocument()
    })
  })
})
