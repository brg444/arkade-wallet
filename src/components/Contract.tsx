import { useContext, useEffect, useId, useState, useSyncExternalStore, type KeyboardEvent, type ReactNode } from 'react'
import Glyph, { type GlyphName } from '../icons/Glyph'
import { hapticLight, hapticSubtle } from '../lib/haptics'
import { translate } from '../lib/i18n'
import { Language } from '../lib/types'
import { NavigationContext, Pages } from '../providers/navigation'
import Button from './Button'
import SheetModal from './SheetModal'
import './Contract.css'

/**
 * The blocks Predict, Earn, Protect and Get dollars share: every contract opens on Choose,
 * commits in the firm price drawer, then is tracked with one status vocabulary. Each
 * feature keeps its own quoting and funding; these blocks only show what it hands them.
 * The contract features ship in English only.
 */
export const t = (key: string, params?: Record<string, string | number>) => translate(Language.English, key, params)

/** The three answers every contract gives, always in this order. */
export interface Disclosure {
  lose: string
  when: string
  falls: string
}

export type ContractStatus = 'waiting' | 'open' | 'settling' | 'settled' | 'returned' | 'action'

const STATUS: Record<ContractStatus, { label: () => string; tone: '' | 'open' | 'act' }> = {
  waiting: { label: () => t('contract.statusWaiting'), tone: '' },
  open: { label: () => t('contract.statusOpen'), tone: 'open' },
  settling: { label: () => t('contract.statusSettling'), tone: '' },
  settled: { label: () => t('contract.statusSettled'), tone: '' },
  returned: { label: () => t('contract.statusReturned'), tone: '' },
  action: { label: () => t('contract.statusAction'), tone: 'act' },
}

export const isEnded = (status: ContractStatus) => status === 'settled' || status === 'returned'

function StatusTag({ status }: { status: ContractStatus }) {
  const { label, tone } = STATUS[status]
  return <span className={tone ? `cx-tag cx-tag--${tone}` : 'cx-tag'}>{label()}</span>
}

/** The column every contract screen stacks its blocks in, inside the wallet's Content. */
export function ContractBody({ children, testId }: { children: ReactNode; testId?: string }) {
  return (
    <div className='cx-body' data-testid={testId}>
      {children}
    </div>
  )
}

/** The one figure a screen leads with, and what it is, on one line. */
export function Hero({
  number,
  what,
  note,
  live,
  testId,
}: {
  number: string
  what: string
  note?: string
  live?: boolean
  testId?: string
}) {
  return (
    <div className='cx-figure' aria-live={live ? 'polite' : undefined}>
      <p className='cx-figure__line'>
        <span className='cx-figure__number cx-num' data-testid={testId}>
          {number}
        </span>
        <span className='cx-figure__what'>{what}</span>
      </p>
      {note ? <p className='cx-note'>{note}</p> : null}
    </div>
  )
}

/** The hero as an amount the person types (Get dollars asks for the dollars first). */
export function HeroInput({
  label,
  value,
  onChange,
  what,
  note,
  testId,
}: {
  label: string
  value: string
  onChange: (value: string) => void
  what: string
  note?: string
  testId?: string
}) {
  const noteId = useId()
  return (
    <div className='cx-figure'>
      <p className='cx-figure__line'>
        {/* the hidden copy of the value sizes the field to its own glyphs, so no digit is clipped */}
        <span className='cx-figure__number cx-figure__field cx-num' data-value={value || ' '}>
          <input
            className='cx-figure__input'
            inputMode='decimal'
            autoComplete='off'
            aria-label={label}
            aria-describedby={note ? noteId : undefined}
            value={value}
            size={1}
            onChange={(event) => onChange(event.target.value)}
            data-testid={testId}
          />
        </span>
        <span className='cx-figure__what'>{what}</span>
      </p>
      {note ? (
        <p id={noteId} className='cx-note' aria-live='polite'>
          {note}
        </p>
      ) : null}
    </div>
  )
}

interface ChoiceOption<T extends string> {
  id: T
  label: string
  icon?: GlyphName
  /** Cards only: what the side pays, under its name. */
  sub?: string
  /** Calls only: a short figure beside the name, such as a rate or a multiplier. */
  badge?: string
}

function handleRadioKeys(event: KeyboardEvent<HTMLDivElement>, count: number, onMove?: (index: number) => void) {
  if (!count) return
  const radios = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="radio"]'))
  const current = radios.indexOf(document.activeElement as HTMLButtonElement)
  if (current < 0) return
  let next = current
  if (event.key === 'ArrowRight' || event.key === 'ArrowDown') next = (current + 1) % count
  else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') next = (current - 1 + count) % count
  else if (event.key === 'Home') next = 0
  else if (event.key === 'End') next = count - 1
  else return
  event.preventDefault()
  radios[next]?.focus()
  onMove?.(next)
}

/** The contract's direction: a segmented radio group, cards that carry their own outcome,
 *  or calls (icon, name and a badge), as Get dollars' upside choice. */
export function Choice<T extends string>({
  label,
  options,
  value,
  onChange,
  cards,
  calls,
  testIdPrefix,
}: {
  label: string
  options: ChoiceOption<T>[]
  value: T
  onChange: (value: T) => void
  cards?: boolean
  calls?: boolean
  testIdPrefix?: string
}) {
  const activeIndex = Math.max(
    0,
    options.findIndex((option) => option.id === value),
  )
  return (
    <div
      className={cards ? 'cx-choice cx-choice--cards' : calls ? 'cx-choice cx-choice--calls' : 'cx-choice'}
      role='radiogroup'
      aria-label={label}
      onKeyDown={(event) =>
        handleRadioKeys(event, options.length, (next) => {
          hapticSubtle()
          onChange(options[next]!.id)
        })
      }
    >
      {options.map((option, index) => (
        <button
          key={option.id}
          type='button'
          role='radio'
          tabIndex={index === activeIndex ? 0 : -1}
          aria-checked={option.id === value}
          data-testid={testIdPrefix ? `${testIdPrefix}-${option.id}` : undefined}
          onClick={() => {
            hapticSubtle()
            onChange(option.id)
          }}
        >
          {calls ? (
            <>
              {option.icon ? <Glyph name={option.icon} size={18} strokeWidth={2} /> : null}
              {option.label}
              {option.badge ? <span className='cx-choice__badge cx-num'>{option.badge}</span> : null}
            </>
          ) : cards ? (
            <>
              <span className='cx-choice__head'>
                {option.icon ? <Glyph name={option.icon} size={20} strokeWidth={2} /> : null}
                {option.label}
              </span>
              {option.sub ? <span className='cx-sub cx-num'>{option.sub}</span> : null}
            </>
          ) : (
            option.label
          )}
        </button>
      ))}
    </div>
  )
}

export interface TermRow {
  label: string
  value: string
  sub?: string
  /** Rows the person can change open their choices; the rest are read only. */
  onClick?: () => void
  testId?: string
}

/** Every term of the contract, one row each, in the order it reads. */
export function Terms({ rows }: { rows: TermRow[] }) {
  return (
    <div className='cx-terms'>
      {rows.map((row) => {
        const content = (
          <>
            <span className='cx-term__label'>{row.label}</span>
            <span className='cx-term__value cx-num'>
              {row.value}
              {row.sub ? <small> {row.sub}</small> : null}
            </span>
            {row.onClick ? <Glyph name='chevronRight' size={20} strokeWidth={2} /> : <span />}
          </>
        )
        return row.onClick ? (
          <button
            key={row.label}
            type='button'
            className='cx-term'
            aria-haspopup='dialog'
            data-testid={row.testId}
            onClick={() => {
              hapticLight()
              row.onClick?.()
            }}
          >
            {content}
          </button>
        ) : (
          <div key={row.label} className='cx-term' data-testid={row.testId}>
            {content}
          </div>
        )
      })}
    </div>
  )
}

/** Label and value pairs: how a contract ends on Choose, and what happened once it has. */
export function KeyValue({ rows, testId }: { rows: [string, string][]; testId?: string }) {
  return (
    <dl className='cx-kv' data-testid={testId}>
      {rows.map(([label, value]) => (
        <div key={label}>
          <dt>{label}</dt>
          <dd className='cx-num'>{value}</dd>
        </div>
      ))}
    </dl>
  )
}

function DisclosureList({
  disclosure,
  withLose = true,
  testId,
}: {
  disclosure: Disclosure
  withLose?: boolean
  testId?: string
}) {
  return (
    <dl className='cx-disclosure' data-testid={testId}>
      {withLose ? (
        <div>
          <dt>{t('contract.loseQ')}</dt>
          <dd>{disclosure.lose}</dd>
        </div>
      ) : null}
      <div>
        <dt>{t('contract.whenQ')}</dt>
        <dd>{disclosure.when}</dd>
      </div>
      <div>
        <dt>{t('contract.fallsQ')}</dt>
        <dd>{disclosure.falls}</dd>
      </div>
    </dl>
  )
}

/** A drawer with a centred title, its body and one row of buttons, on the wallet's SheetModal. */
export function ContractSheet({
  isOpen,
  onClose,
  title,
  children,
  foot,
  dismissible = true,
  testId,
}: {
  isOpen: boolean
  onClose: () => void
  title: string
  children: ReactNode
  foot: ReactNode
  dismissible?: boolean
  testId?: string
}) {
  const id = useId()
  return (
    <SheetModal isOpen={isOpen} onClose={onClose} labelledBy={id} dismissible={dismissible}>
      <div className='cx-sheet' data-testid={testId}>
        <h2 id={id} className='cx-sheet__title'>
          {title}
        </h2>
        <div className='cx-sheet__body'>{children}</div>
        <div className='cx-sheet__foot'>{foot}</div>
      </div>
    </SheetModal>
  )
}

/**
 * The first answer of the disclosure in its place on Choose and Track; a tap opens all
 * three in a drawer, under the contract in one sentence.
 */
export function LoseLine({ recap, disclosure, testId }: { recap: string; disclosure: Disclosure; testId?: string }) {
  const [open, setOpen] = useState(false)
  return (
    <>
      <button
        type='button'
        className='cx-line'
        aria-haspopup='dialog'
        data-testid={testId}
        onClick={() => {
          hapticLight()
          setOpen(true)
        }}
      >
        <span className='cx-line__q'>{t('contract.loseQ')}</span>
        <span className='cx-line__a'>{disclosure.lose}</span>
        <Glyph name='chevronRight' size={20} strokeWidth={2} />
      </button>
      <ContractSheet
        isOpen={open}
        onClose={() => setOpen(false)}
        title={t('contract.loseQ')}
        foot={<Button label={t('contract.done')} secondary onClick={() => setOpen(false)} />}
      >
        <p className='cx-lead'>{recap}</p>
        <DisclosureList disclosure={disclosure} />
      </ContractSheet>
    </>
  )
}

export interface PickOption<T extends string | number> {
  id: T
  title: string
  sub?: string
  /** What the term would pay or cost, as an estimate. */
  right?: string
}

/** A term's choices in a drawer, each with its estimate; picking one closes it. */
export function OptionsSheet<T extends string | number>({
  isOpen,
  onClose,
  title,
  options,
  value,
  onChange,
  note = t('contract.estimatesNote'),
  children,
  testIdPrefix,
}: {
  isOpen: boolean
  onClose: () => void
  title: string
  options: PickOption<T>[]
  value: T
  onChange: (value: T) => void
  note?: string
  /** Anything a choice list cannot say, such as a typed amount. */
  children?: ReactNode
  testIdPrefix?: string
}) {
  const activeIndex = Math.max(
    0,
    options.findIndex((option) => option.id === value),
  )
  return (
    <ContractSheet
      isOpen={isOpen}
      onClose={onClose}
      title={title}
      foot={<Button label={t('contract.done')} onClick={onClose} />}
    >
      {children}
      {options.length ? (
        <div
          className='cx-options'
          role='radiogroup'
          aria-label={title}
          onKeyDown={(event) => handleRadioKeys(event, options.length)}
        >
          {options.map((option, index) => (
            <button
              key={option.id}
              type='button'
              role='radio'
              tabIndex={index === activeIndex ? 0 : -1}
              className='cx-option'
              aria-checked={option.id === value}
              data-testid={testIdPrefix ? `${testIdPrefix}-${option.id}` : undefined}
              onClick={() => {
                hapticSubtle()
                onChange(option.id)
                onClose()
              }}
            >
              <span>
                <strong className='cx-title cx-num'>{option.title}</strong>
                {option.sub ? <span className='cx-sub cx-num'>{option.sub}</span> : null}
              </span>
              <span className='cx-option__right cx-num'>{option.right}</span>
              <span className='cx-option__mark'>
                {option.id === value ? <Glyph name='check' size={20} strokeWidth={2.25} /> : null}
              </span>
            </button>
          ))}
        </div>
      ) : null}
      {note ? <p className='cx-note'>{note}</p> : null}
    </ContractSheet>
  )
}

/**
 * The foot when the wallet simply holds too little: the reason as a note, which drops out on
 * short screens because the button says it too, and a way to add Bitcoin.
 */
export function AddBitcoinFoot({ reason, testId }: { reason: string; testId?: string }) {
  const { navigate } = useContext(NavigationContext)
  return (
    <>
      <p className='cx-note cx-optional' role='status' data-testid={testId}>
        {reason}
      </p>
      <Button
        secondary
        label={t('contract.addBitcoin')}
        onClick={() => navigate(Pages.ReceiveQRCode)}
        testId='contract-add-bitcoin'
      />
    </>
  )
}

export function Notice({
  tone = '',
  children,
  testId,
}: {
  tone?: '' | 'stop' | 'act'
  children: ReactNode
  testId?: string
}) {
  return (
    <p
      className={tone ? `cx-notice cx-notice--${tone}` : 'cx-notice'}
      role={tone === 'stop' ? 'alert' : 'status'}
      data-testid={testId}
    >
      <Glyph name={tone ? 'alert' : 'info'} size={20} strokeWidth={2} />
      <span>{children}</span>
    </p>
  )
}

/** What the firm price drawer shows: the desk is asked, answers, lets the price lapse or says no. */
export type FirmPrice =
  | { state: 'fetching' }
  | {
      state: 'held'
      number: string
      what: string
      secondsLeft: number
      secondsHeld: number
      disclosure: Disclosure
      ack: string
      /** The amount on the commit button can change with the firm price. */
      confirm?: string
      busy?: boolean
      warning?: string
      error?: string
    }
  | { state: 'expired'; error?: string }
  | { state: 'refused'; message: string; cta: string; onCta: () => void }

const clock = (seconds: number) => `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`

/**
 * The commitment, as a drawer over Choose: the contract in one sentence, the firm figure
 * and how long it is held, the three answers in full, and an acknowledgement in the
 * holder's own numbers before the one button that sends anything.
 */
export function FirmPriceSheet({
  isOpen,
  onClose,
  recap,
  price,
  confirm,
  onConfirm,
  onRetry,
}: {
  isOpen: boolean
  onClose: () => void
  recap: string
  price: FirmPrice
  confirm: string
  onConfirm: () => void
  onRetry: () => void
}) {
  const [understood, setUnderstood] = useState(false)
  const held = price.state === 'held' ? price : null
  // a new price or terms is a new acknowledgement
  const heldNumber = held?.number
  const heldAck = held?.ack
  useEffect(() => setUnderstood(false), [isOpen, heldNumber, heldAck])
  const busy = Boolean(held?.busy)

  const foot =
    price.state === 'expired' ? (
      <Button label={t('contract.firmRetry')} onClick={onRetry} testId='contract-firm-retry' />
    ) : price.state === 'refused' ? (
      <Button label={price.cta} onClick={price.onCta} testId='contract-firm-refused-cta' />
    ) : (
      <Button
        label={held?.confirm ?? confirm}
        disabled={!held || !understood}
        loading={busy}
        onClick={onConfirm}
        testId='contract-firm-confirm'
      />
    )

  return (
    <ContractSheet
      isOpen={isOpen}
      onClose={onClose}
      title={t('contract.firmTitle')}
      foot={foot}
      dismissible={!busy}
      testId='contract-firm-sheet'
    >
      <p className='cx-lead'>{recap}</p>
      {price.state === 'fetching' ? (
        <>
          <div className='cx-skeleton' aria-hidden='true' />
          <p className='cx-note' role='status'>
            {t('contract.firmFetching')}
          </p>
        </>
      ) : price.state === 'expired' ? (
        <>
          <Notice testId='contract-firm-expired'>{t('contract.firmExpired')}</Notice>
          {price.error ? <Notice tone='stop'>{price.error}</Notice> : null}
        </>
      ) : price.state === 'refused' ? (
        <Notice tone='stop' testId='contract-firm-refused'>
          {price.message}
        </Notice>
      ) : (
        (() => {
          const max = Math.max(price.secondsHeld, 1)
          const left = Math.min(Math.max(0, price.secondsLeft), max)
          return (
            <>
              <div className='cx-price'>
                <Hero number={price.number} what={price.what} live testId='contract-firm-figure' />
                <div className='cx-hold'>
                  <span>
                    {t('contract.heldFor')} <b className='cx-num'>{clock(left)}</b>
                  </span>
                  <div
                    className='cx-meter'
                    role='progressbar'
                    aria-label={t('contract.heldMeter')}
                    aria-valuemin={0}
                    aria-valuemax={max}
                    aria-valuenow={left}
                  >
                    <i style={{ width: `${Math.round((left / max) * 100)}%` }} />
                  </div>
                </div>
              </div>
              <DisclosureList disclosure={price.disclosure} withLose={false} testId='contract-firm-disclosure' />
              {price.warning ? <Notice tone='act'>{price.warning}</Notice> : null}
              {price.error ? <Notice tone='stop'>{price.error}</Notice> : null}
              <label className='cx-ack'>
                <input
                  type='checkbox'
                  checked={understood}
                  disabled={busy}
                  onChange={(event) => setUnderstood(event.target.checked)}
                  data-testid='contract-firm-ack'
                />
                <span>{price.ack}</span>
              </label>
            </>
          )
        })()
      )}
    </ContractSheet>
  )
}

export function Status({
  word,
  detail,
  live,
  testId,
}: {
  word: string
  detail: string
  live?: boolean
  testId?: string
}) {
  return (
    <div className='cx-status' data-testid={testId} aria-live={live ? 'polite' : undefined}>
      <p className='cx-status__word'>{word}</p>
      <p className='cx-status__detail'>{detail}</p>
    </div>
  )
}

export function Summary({ icon, title, sub }: { icon: GlyphName; title: string; sub: string }) {
  return (
    <div className='cx-summary'>
      <span className='cx-well'>
        <Glyph name={icon} size={20} strokeWidth={2} />
      </span>
      <div>
        <strong className='cx-title cx-num'>{title}</strong>
        <span className='cx-sub cx-num'>{sub}</span>
      </div>
    </div>
  )
}

export interface ContractRowData {
  id: string
  icon: GlyphName
  title: string
  sub: string
  status: ContractStatus
  /** When it settles or closes (unix seconds), for Home's "next settles" line. */
  endsAt?: number
}

export type ContractFeature = 'predict' | 'sovereign' | 'dollars'

// Home and the desktop pane open a contract on its feature's page: the page takes it on mount.
let requestedContract: { id: string; feature?: ContractFeature } | null = null
export const openContractOnArrival = (id: string, feature?: ContractFeature) => {
  requestedContract = { id, feature }
}
export function takeRequestedContract(feature?: ContractFeature): string | null {
  if (!requestedContract) return null
  if (feature && requestedContract.feature && requestedContract.feature !== feature) return null
  const { id } = requestedContract
  requestedContract = null
  return id
}

/** Open contracts first, those that need the holder at the top; ended ones on their own tab. */
export function ContractList({
  rows,
  onSelect,
  testId,
}: {
  rows: ContractRowData[]
  onSelect: (id: string) => void
  testId?: string
}) {
  const [show, setShow] = useState<'open' | 'ended'>('open')
  const ended = rows.filter((row) => isEnded(row.status))
  const open = rows
    .filter((row) => !isEnded(row.status))
    .sort((a, b) => Number(b.status === 'action') - Number(a.status === 'action'))
  const shown = show === 'open' ? open : ended
  if (!rows.length) {
    return (
      <div className='cx-empty' data-testid={testId}>
        <span className='cx-well'>
          <Glyph name='lines' size={20} strokeWidth={2} />
        </span>
        <p className='cx-section'>{t('contract.emptyTitle')}</p>
        <p className='cx-note'>{t('contract.emptyBody')}</p>
      </div>
    )
  }
  return (
    <div className='cx-body cx-body--flush' data-testid={testId}>
      <Choice
        label={t('contract.shown')}
        value={show}
        onChange={setShow}
        options={[
          { id: 'open', label: t('contract.openCount', { count: open.length }) },
          { id: 'ended', label: t('contract.endedCount', { count: ended.length }) },
        ]}
      />
      <ul className='cx-list'>
        {shown.map((row) => (
          <li key={row.id}>
            <button
              type='button'
              className='cx-row'
              data-testid={`contract-row-${row.id}`}
              onClick={() => {
                hapticLight()
                onSelect(row.id)
              }}
            >
              <span className='cx-well'>
                <Glyph name={row.icon} size={20} strokeWidth={2} />
              </span>
              <span className='cx-row__text'>
                <strong className='cx-title cx-num'>{row.title}</strong>
                <span className='cx-sub cx-num'>{row.sub}</span>
              </span>
              <StatusTag status={row.status} />
            </button>
          </li>
        ))}
      </ul>
    </div>
  )
}

// The desktop pane is hidden or shown once for the whole wallet, and stays that way.
const PANE_KEY = 'contracts-pane-hidden'
const paneListeners = new Set<() => void>()
let memoryPaneOpen = true
let storageWritable = true
const paneOpen = () => {
  if (!storageWritable) return memoryPaneOpen
  try {
    return localStorage.getItem(PANE_KEY) !== '1'
  } catch {
    return memoryPaneOpen
  }
}
const subscribePane = (listener: () => void) => {
  paneListeners.add(listener)
  const onStorage = (event: StorageEvent) => {
    if (event.key === null || event.key === PANE_KEY) listener()
  }
  if (typeof window !== 'undefined') window.addEventListener('storage', onStorage)
  return () => {
    paneListeners.delete(listener)
    if (typeof window !== 'undefined') window.removeEventListener('storage', onStorage)
  }
}

/** Whether the desktop contracts pane is showing, shared by Home and the four features. */
export function useContractPane(): { open: boolean; toggle: () => void } {
  const open = useSyncExternalStore(subscribePane, paneOpen, paneOpen)
  const toggle = () => {
    const next = !paneOpen()
    memoryPaneOpen = next
    try {
      localStorage.setItem(PANE_KEY, next ? '0' : '1')
      storageWritable = true
    } catch {
      // private windows keep it in memory for this page
      storageWritable = false
    }
    for (const listener of paneListeners) listener()
  }
  return { open, toggle }
}

/**
 * A desktop page with its contracts beside it: the page in the main column and the pane on
 * the right, which hides completely. While hidden, the page header carries the pane's button
 * (see `paneButton`), with a dot when a contract needs the holder.
 */
export function ContractDesk({
  active = true,
  pane,
  paneOpen: open,
  onHidePane,
  children,
}: {
  active?: boolean
  pane: ReactNode
  paneOpen: boolean
  onHidePane: () => void
  children: ReactNode
}) {
  const id = useId()
  if (!active) return <>{children}</>
  return (
    <div className={open ? 'cx-desk' : 'cx-desk cx-desk--solo'} data-testid='contract-desk'>
      <div className='cx-desk__main'>{children}</div>
      {open ? (
        <aside className='cx-desk__pane' aria-labelledby={id} data-testid='contract-pane'>
          <header className='cx-desk__bar'>
            <h2 id={id} className='cx-section'>
              {t('contract.yourContracts')}
            </h2>
            <button
              type='button'
              className='icon-button cx-pane-toggle'
              aria-label={t('contract.hideContracts')}
              aria-expanded
              data-testid='contract-pane-toggle'
              onClick={() => {
                hapticLight()
                onHidePane()
              }}
            >
              <Glyph name='panel' size={22} />
            </button>
          </header>
          {pane}
        </aside>
      ) : null}
    </div>
  )
}

/** Props for the wallet Header's aux button that brings the hidden pane back. */
export function paneButton(
  rows: readonly ContractRowData[],
  onShow: () => void,
): { auxIcon: JSX.Element; auxAriaLabel: string; auxFunc: () => void; auxExpanded: boolean } {
  const live = rows.filter((row) => !isEnded(row.status))
  const openCount = live.length
  const actionCount = live.filter((row) => row.status === 'action').length
  return {
    auxIcon: (
      <span className='cx-pane-toggle'>
        <Glyph name='panel' size={22} />
        {actionCount ? <i className='cx-dot' aria-hidden='true' /> : null}
      </span>
    ),
    auxAriaLabel: actionCount
      ? t('contract.showContractsAction', { open: openCount, action: actionCount })
      : t('contract.showContracts', { open: openCount }),
    auxFunc: onShow,
    auxExpanded: false,
  }
}
