import { useContext, useEffect, useMemo, useState } from 'react'
import Glyph from '../../icons/Glyph'
import TransactionsList, { activityRowId, shouldHideDevAssetTx } from '../../components/TransactionsList'
import { EmptyTxList } from '../../components/Empty'
import { activityCounterparty, activityCsv, downloadText } from '../../lib/activityExport'
import { CONTACTS_CHANGED, contactAddressForActivity, readContacts } from '../../lib/contacts'
import { hapticSubtle } from '../../lib/haptics'
import type { Tx } from '../../lib/types'
import { FlowContext } from '../../providers/flow'
import { WalletContext } from '../../providers/wallet'
import { useTranslation } from '../../providers/language'
import Transaction from './Transaction'

type Kind = 'all' | 'received' | 'sent' | 'swap'
type Span = 'all' | '7' | '30' | '90' | '365'
const DAY_S = 86_400

/**
 * Activity on a desktop window: the list beside the selected transaction, with
 * search, a type and a date filter, and an export of what the filters show.
 */
export default function ActivityDesk() {
  const { assetMetadataCache, txs } = useContext(WalletContext)
  const { setTxInfo } = useContext(FlowContext)
  const { t } = useTranslation()
  const [query, setQuery] = useState('')
  const [kind, setKind] = useState<Kind>('all')
  const [span, setSpan] = useState<Span>('all')
  const [selected, setSelected] = useState<string>()
  // Read again whenever a contact is saved or renamed, here in the detail pane or in another tab.
  const [contactsSeen, setContactsSeen] = useState(0)
  useEffect(() => {
    const reread = () => setContactsSeen((n) => n + 1)
    window.addEventListener(CONTACTS_CHANGED, reread)
    window.addEventListener('storage', reread)
    return () => {
      window.removeEventListener(CONTACTS_CHANGED, reread)
      window.removeEventListener('storage', reread)
    }
  }, [])

  const contacts = useMemo(
    () => new Map(readContacts().flatMap((c) => (c.name?.trim() ? [[c.address, c.name.trim()] as const] : []))),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [contactsSeen],
  )

  const predicate = useMemo(() => {
    const needle = query.trim().toLowerCase()
    const from = span === 'all' ? 0 : Math.floor(Date.now() / 1000) - Number(span) * DAY_S
    return (tx: Tx) => {
      // an exit leaves the balance the way a send does, so it is filed with sends
      if (kind !== 'all' && (kind === 'sent' ? tx.type !== 'sent' && tx.type !== 'exit' : tx.type !== kind))
        return false
      if (from && tx.createdAt < from) return false
      if (!needle) return true
      const haystack = [
        String(tx.amount),
        (tx.amount / 1e8).toFixed(8),
        tx.destination,
        activityCounterparty(tx, (address) => contacts.get(address)),
        contactAddressForActivity(tx),
        tx.lnurl?.address,
        tx.explorable,
        tx.redeemTxid,
        tx.roundTxid,
        tx.boardingTxid,
      ]
      return haystack.some((value) => value?.toLowerCase().includes(needle))
    }
  }, [query, kind, span, contacts])

  const shown = useMemo(
    () => txs.filter((tx) => !shouldHideDevAssetTx(tx, assetMetadataCache)).filter(predicate),
    [txs, assetMetadataCache, predicate],
  )
  const current = shown.find((tx) => activityRowId(tx) === selected) ?? shown[0]

  // The pane always shows a transaction while the list has one.
  useEffect(() => {
    if (current) setTxInfo(current)
  }, [current, setTxInfo])

  const exportCsv = () => {
    hapticSubtle()
    const day = new Date().toISOString().slice(0, 10)
    downloadText(
      `arkade-activity-${day}.csv`,
      activityCsv(shown, (address) => contacts.get(address)),
    )
  }

  const kinds: { value: Kind; label: string }[] = [
    { value: 'all', label: t('wallet.filterAll') },
    { value: 'received', label: t('wallet.filterReceived') },
    { value: 'sent', label: t('wallet.filterSent') },
    { value: 'swap', label: t('wallet.filterSwaps') },
  ]

  return (
    <div className='activity-desk'>
      <div className='activity-desk__head'>
        <h1 className='activity-desk__title'>{t('wallet.activity')}</h1>
        <button
          type='button'
          className='activity-desk__button'
          onClick={exportCsv}
          disabled={shown.length === 0}
          data-testid='activity-export'
        >
          <Glyph name='download' size={16} strokeWidth={2} />
          {t('wallet.exportCsv')}
        </button>
      </div>
      <div className='activity-desk__tools'>
        <label className='activity-desk__search'>
          <Glyph name='search' size={16} strokeWidth={2} />
          <span className='sr-only'>{t('wallet.searchActivity')}</span>
          <input
            type='search'
            value={query}
            placeholder={t('wallet.searchActivityPlaceholder')}
            onChange={(event) => setQuery(event.target.value)}
            data-testid='activity-search'
          />
        </label>
        <div className='activity-desk__kinds' role='radiogroup' aria-label={t('wallet.filterType')}>
          {kinds.map((option) => (
            <button
              key={option.value}
              type='button'
              role='radio'
              aria-checked={kind === option.value}
              className='activity-desk__kind'
              data-testid={`activity-kind-${option.value}`}
              onClick={() => setKind(option.value)}
            >
              {option.label}
            </button>
          ))}
        </div>
        <label className='activity-desk__span'>
          <span className='sr-only'>{t('wallet.filterDate')}</span>
          <select value={span} onChange={(event) => setSpan(event.target.value as Span)} data-testid='activity-span'>
            <option value='all'>{t('wallet.dateAllTime')}</option>
            <option value='7'>{t('wallet.dateLast7')}</option>
            <option value='30'>{t('wallet.dateLast30')}</option>
            <option value='90'>{t('wallet.dateLast90')}</option>
            <option value='365'>{t('wallet.dateLastYear')}</option>
          </select>
        </label>
      </div>
      <div className='activity-desk__body'>
        <div className='activity-desk__list' data-testid='activity-desk-list'>
          {txs.length === 0 ? (
            <EmptyTxList />
          ) : shown.length === 0 ? (
            <p className='activity-desk__none'>{t('wallet.noMatchingActivity')}</p>
          ) : (
            <TransactionsList
              key={`${kind}-${span}`}
              predicate={predicate}
              onSelect={(tx) => setSelected(activityRowId(tx))}
              selectedId={current ? activityRowId(current) : undefined}
              scrollSelector='.activity-desk__list'
            />
          )}
        </div>
        <section className='activity-desk__detail' aria-label={t('wallet.transaction')} data-testid='activity-detail'>
          {current ? (
            <Transaction key={activityRowId(current)} embedded row={current} />
          ) : (
            <p className='activity-desk__none'>{t('wallet.selectTransaction')}</p>
          )}
        </section>
      </div>
    </div>
  )
}
