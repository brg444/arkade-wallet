import userEvent from '@testing-library/user-event'
import { act, render, screen, waitFor } from '@testing-library/react'
import { saveContact } from '../../../lib/contacts'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import Activity from '../../../screens/Wallet/Activity'
import { FlowContext } from '../../../providers/flow'
import { WalletContext } from '../../../providers/wallet'
import type { Tx } from '../../../lib/types'
import { mockFlowContextValue, mockWalletContextValue } from '../mocks'

// The shared list is exercised elsewhere; here it only shows what the page's filter lets through.
vi.mock('../../../components/TransactionsList', () => ({
  default: ({
    predicate,
    onSelect,
    selectedId,
  }: {
    predicate?: (tx: Tx) => boolean
    onSelect?: (tx: Tx) => void
    selectedId?: string
  }) => {
    const txs = (globalThis as unknown as { __txs: Tx[] }).__txs.filter((tx) => !predicate || predicate(tx))
    return (
      <div data-testid='desk-rows'>
        {txs.map((tx) => (
          <button key={tx.historyKey} aria-current={tx.historyKey === selectedId} onClick={() => onSelect?.(tx)}>
            {tx.historyKey}
          </button>
        ))}
      </div>
    )
  },
  activityRowId: (tx: Tx) => tx.historyKey ?? 'tx',
  shouldHideDevAssetTx: () => false,
}))
vi.mock('../../../screens/Wallet/Transaction', () => ({
  default: ({ row }: { row?: Tx }) => <div data-testid='tx-detail'>{row?.historyKey}</div>,
}))

const now = Math.floor(Date.now() / 1000)
const row = (key: string, type: string, amount: number, agoDays: number, extra: Partial<Tx> = {}): Tx => ({
  ...(mockWalletContextValue.txs[0] as Tx),
  historyKey: key,
  type,
  amount,
  createdAt: now - agoDays * 86_400,
  redeemTxid: `${key}-txid`,
  ...extra,
})
const txs = [
  row('a', 'received', 600_000, 0),
  row('b', 'sent', 120_000, 2, { destination: 'ark1maria' }),
  row('c', 'received', 340, 45),
]

function renderDesk(setTxInfo = vi.fn(), list = txs) {
  ;(globalThis as unknown as { __txs: Tx[] }).__txs = list
  render(
    <FlowContext.Provider value={{ ...mockFlowContextValue, setTxInfo } as any}>
      <WalletContext.Provider value={{ ...mockWalletContextValue, txs: list } as any}>
        <Activity />
      </WalletContext.Provider>
    </FlowContext.Provider>,
  )
  return setTxInfo
}

const rows = () => screen.getByTestId('desk-rows').querySelectorAll('button')

describe('Activity on a desktop window', () => {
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

  it('shows the list beside the first transaction', () => {
    const setTxInfo = renderDesk()
    expect(screen.getByRole('heading', { name: 'Activity' })).toBeInTheDocument()
    expect(rows()).toHaveLength(3)
    expect(screen.getByTestId('tx-detail')).toBeInTheDocument()
    expect(setTxInfo).toHaveBeenCalledWith(txs[0])
  })

  it('searches amounts, addresses and transaction IDs', async () => {
    renderDesk()
    await userEvent.type(screen.getByTestId('activity-search'), 'ark1maria')
    expect([...rows()].map((b) => b.textContent)).toEqual(['b'])
    await userEvent.clear(screen.getByTestId('activity-search'))
    await userEvent.type(screen.getByTestId('activity-search'), '0.00000340')
    expect([...rows()].map((b) => b.textContent)).toEqual(['c'])
  })

  it('filters by type and date range', async () => {
    renderDesk()
    await userEvent.click(screen.getByTestId('activity-kind-sent'))
    expect([...rows()].map((b) => b.textContent)).toEqual(['b'])
    await userEvent.click(screen.getByTestId('activity-kind-all'))
    await userEvent.selectOptions(screen.getByTestId('activity-span'), '30')
    expect([...rows()].map((b) => b.textContent)).toEqual(['a', 'b'])
  })

  it('shows the picked transaction in the pane', async () => {
    const setTxInfo = renderDesk()
    await userEvent.click(screen.getByRole('button', { name: 'b' }))
    await waitFor(() => expect(setTxInfo).toHaveBeenLastCalledWith(txs[1]))
    expect(screen.getByRole('button', { name: 'b' })).toHaveAttribute('aria-current', 'true')
  })

  it('hands the pane the picked row itself, so its first render already shows it', async () => {
    renderDesk()
    expect(screen.getByTestId('tx-detail')).toHaveTextContent('a')
    await userEvent.click(screen.getByRole('button', { name: 'c' }))
    expect(screen.getByTestId('tx-detail')).toHaveTextContent('c')
  })

  it('files an exit with sends', async () => {
    renderDesk(vi.fn(), [...txs, row('d', 'exit', 50_000, 1)])
    await userEvent.click(screen.getByTestId('activity-kind-sent'))
    expect([...rows()].map((b) => b.textContent)).toEqual(['b', 'd'])
  })

  it('finds a contact by a name saved after the page opened', async () => {
    localStorage.removeItem('contacts')
    renderDesk(vi.fn(), [...txs, row('e', 'sent', 9_000, 1, { lnurl: { address: 'pay@getalby.com' } })])
    await userEvent.type(screen.getByTestId('activity-search'), 'rosa')
    expect(screen.queryByTestId('desk-rows')).not.toBeInTheDocument()
    act(() => {
      expect(saveContact('pay@getalby.com', 'Rosa')).toBe(true)
    })
    await waitFor(() => expect([...rows()].map((b) => b.textContent)).toEqual(['e']))
    localStorage.removeItem('contacts')
  })

  it('exports what the filters show as CSV', async () => {
    const blobs: Blob[] = []
    const create = vi.fn((blob: Blob) => (blobs.push(blob), 'blob:x'))
    Object.assign(URL, { createObjectURL: create, revokeObjectURL: vi.fn() })
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})
    renderDesk()
    await userEvent.click(screen.getByTestId('activity-kind-sent'))
    await userEvent.click(screen.getByTestId('activity-export'))
    expect(click).toHaveBeenCalled()
    const text = await new Promise<string>((resolve) => {
      const reader = new FileReader()
      reader.onload = () => resolve(String(reader.result))
      reader.readAsText(blobs[0])
    })
    const lines = text.trim().split('\r\n')
    expect(lines[0]).toContain('Amount (sats)')
    expect(lines).toHaveLength(2)
    expect(lines[1]).toContain(',Sent,-120000,')
  })
})
