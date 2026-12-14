import { useContext, useEffect, useMemo, useState, type ReactNode } from 'react'
import Button from '../../../../components/Button'
import ButtonsOnBottom from '../../../../components/ButtonsOnBottom'
import Content from '../../../../components/Content'
import { AddBitcoinFoot, Choice, Notice } from '../../../../components/Contract'
import ErrorMessage from '../../../../components/Error'
import Padded from '../../../../components/Padded'
import SheetModal from '../../../../components/SheetModal'
import Glyph from '../../../../icons/Glyph'
import { hapticLight, hapticSubtle } from '../../../../lib/haptics'
import { WalletContext } from '../../../../providers/wallet'
import type { useNcl } from './useNcl'
import './Borrow.css'
import { copy } from './copy'
import {
  backAt,
  bitcoin,
  capFor,
  dayShort,
  describeBorrowError,
  dollars,
  durationOptions,
  fill,
  lockOptions,
  percent,
  shortPrice,
  type LockOption,
} from './model'

type Ncl = ReturnType<typeof useNcl>

interface BorrowSelection {
  option: LockOption | null
  /** The same Strike 1 rank, keep-all, for the cap explainer's comparison. */
  uncapped: LockOption | null
  capped: LockOption | null
  strike2: bigint
}

const parseCents = (text: string): bigint | null => {
  const clean = text.trim().replace(/[$,\s]/g, '')
  if (!/^\d+(\.\d{0,2})?$/.test(clean)) return null
  const value = Math.round(Number(clean) * 100)
  return Number.isSafeInteger(value) && value > 0 ? BigInt(value) : null
}

/**
 * Borrow dollars, Choose: the amount and the duration on the screen, and the terms in one card.
 * Collateral and upside open a sheet each; the rate and what you repay update in place. Each
 * choice is a standard series in the desks' catalog; the screen only picks one.
 */
export default function BorrowChoose({ ncl, now, onReview }: { ncl: Ncl; now: number; onReview: () => void }) {
  const { balance } = useContext(WalletContext)
  const spendableSats = BigInt(Math.max(0, balance ?? 0))
  const [expiry, setExpiry] = useState<number | null>(null)
  const [capped, setCapped] = useState(false)
  const [rank, setRank] = useState(0)
  const [sheet, setSheet] = useState<'collateral' | 'upside' | null>(null)

  const loanCents = parseCents(ncl.amountInput) ?? BigInt(0)
  const durations = useMemo(() => durationOptions(ncl.entries, now), [ncl.entries, now])
  const pickedExpiry = durations.find((d) => d.expiry === expiry)?.expiry ?? durations[0]?.expiry ?? null
  const strike2 = pickedExpiry === null ? null : capFor(ncl.entries, pickedExpiry)
  const uncappedOptions = useMemo(
    () => (pickedExpiry === null ? [] : lockOptions(ncl.entries, pickedExpiry, BigInt(0), loanCents)),
    [ncl.entries, pickedExpiry, loanCents],
  )
  const cappedOptions = useMemo(
    () => (pickedExpiry === null || strike2 === null ? [] : lockOptions(ncl.entries, pickedExpiry, strike2, loanCents)),
    [ncl.entries, pickedExpiry, strike2, loanCents],
  )
  const canChooseGains = uncappedOptions.length > 0 && cappedOptions.length > 0
  const isCapped = cappedOptions.length > 0 && (capped || uncappedOptions.length === 0)
  const options = isCapped ? cappedOptions : uncappedOptions
  const picked = Math.min(rank, Math.max(0, options.length - 1))
  const option = options[picked] ?? null
  const seriesId = option?.entry.series.seriesId ?? ''
  const usdReady = Boolean(option?.entry.usdAssetId)
  // The cap as a rise from today's price, as Get dollars shows it ("Cap +60%")
  const capRise =
    strike2 !== null && ncl.walletSpotCents > 0 ? Math.round((Number(strike2) / ncl.walletSpotCents - 1) * 100) : null

  // The picked loan is the series the hook quotes and opens; dollars go to the USD account when it can.
  const { setSelectedSeriesId, setPayoutRail } = ncl
  useEffect(() => {
    if (seriesId) setSelectedSeriesId(seriesId)
  }, [seriesId, setSelectedSeriesId])
  useEffect(() => {
    setPayoutRail(usdReady ? 'usd' : 'btc')
  }, [usdReady, setPayoutRail])

  // The live quote for the picked loan replaces its estimate once the desks answer (must match amount too).
  const preview =
    ncl.preview && ncl.preview.seriesId === seriesId && ncl.preview.loanAmountCents === loanCents ? ncl.preview : null
  const lockSats = preview?.btcNotionalSats ?? option?.lockSats ?? null
  const repayCents =
    preview?.repaymentAmountCents ??
    (option && lockSats !== null ? (option.entry.series.strike1 * lockSats) / BigInt(100_000_000) : null)

  const maxFromBalance =
    option?.entry.bestIndicative && spendableSats > BigInt(0)
      ? (spendableSats * option.entry.bestIndicative.advanceCentsPerBtc) / BigInt(100_000_000)
      : null
  const overBalance = lockSats !== null && lockSats > spendableSats
  // What the desks can fill now, when they say: the hint never promises more than that
  const deskMaxCents = option?.entry.maxLoanCents ?? null
  const overDesk = deskMaxCents !== null && loanCents > deskMaxCents
  const opensPaused = option?.entry.acceptingOpens === false
  const deskLimits = deskMaxCents !== null && (maxFromBalance === null || deskMaxCents < maxFromBalance)
  const aprOf = (opts: LockOption[]) => {
    const o = opts[Math.min(rank, opts.length - 1)]
    return o ? percent(o.apr) : ''
  }

  // A closing price a quarter above the cap, rounded to $10,000, for the upside sheet's example
  const exampleCents = strike2 !== null ? Math.round((Number(strike2) * 1.25) / 1_000_000) * 1_000_000 : 0

  const selection: BorrowSelection = {
    option,
    uncapped: uncappedOptions[Math.min(rank, uncappedOptions.length - 1)] ?? null,
    capped: cappedOptions[Math.min(rank, cappedOptions.length - 1)] ?? null,
    strike2: strike2 ?? BigInt(0),
  }

  let foot: ReactNode
  if (!ncl.enabled) foot = null
  else if (overBalance)
    foot = <AddBitcoinFoot reason={fill(copy.overBalance, { btc: bitcoin(lockSats!) })} testId='borrow-over-balance' />
  else if (ncl.entries.length === 0)
    foot = <Button label={copy.tryAgain} secondary onClick={() => void ncl.refreshCatalog()} testId='borrow-refresh' />
  else
    foot = (
      <Button
        label={copy.review}
        loading={ncl.firmLoading}
        disabled={
          !option || opensPaused || loanCents <= BigInt(0) || overDesk || !preview || ncl.previewLoading || ncl.busy
        }
        onClick={() => {
          hapticLight()
          onReview()
        }}
        testId='borrow-review'
      />
    )

  return (
    <>
      <Content className='predict-content'>
        <Padded>
          <div className='predict-wrap advance-wrap' data-testid='borrow-choose'>
            <div className='predict-layout borrow-layout'>
              <section className='predict-market' aria-label={copy.amountLabel}>
                <label htmlFor='borrow-amount' className='sr-only'>
                  {copy.amountLabel}
                </label>
                <p className='predict-price advance-amount'>
                  <span aria-hidden='true'>$</span>
                  <span className='advance-amount__field' data-value={ncl.amountInput || '1,000'}>
                    <input
                      id='borrow-amount'
                      inputMode='decimal'
                      autoComplete='off'
                      value={ncl.amountInput}
                      placeholder='1,000'
                      size={1}
                      disabled={ncl.busy}
                      data-testid='borrow-amount'
                      onChange={(event) => ncl.setAmountInput(event.currentTarget.value)}
                    />
                  </span>
                </p>
                <p className='predict-status' data-testid='borrow-hint'>
                  {copy.toBorrow}
                  {deskLimits
                    ? ` · ${fill(copy.upToDesk, { usd: dollars(deskMaxCents!, false) })}`
                    : maxFromBalance !== null
                      ? ` · ${fill(copy.upTo, { usd: dollars(maxFromBalance, false), btc: bitcoin(spendableSats) })}`
                      : ''}
                </p>
                {opensPaused ? (
                  <div data-testid='borrow-paused'>
                    <ErrorMessage error text={copy.opensPaused} />
                  </div>
                ) : overDesk ? (
                  <div data-testid='borrow-over-desk'>
                    <ErrorMessage error text={fill(copy.overDesk, { usd: dollars(deskMaxCents!, false) })} />
                  </div>
                ) : null}
                {ncl.previewError && !ncl.previewLoading && option && !overDesk && !opensPaused ? (
                  <div data-testid='borrow-error'>
                    <ErrorMessage error text={describeBorrowError(ncl.previewError, 'preview')} />
                  </div>
                ) : null}
              </section>

              <section className='predict-ticket borrow-ticket'>
                {!ncl.enabled ? (
                  <Notice testId='borrow-unavailable'>{copy.unavailable}</Notice>
                ) : durations.length === 0 ? (
                  <Notice testId='borrow-no-offers'>{copy.noOffers}</Notice>
                ) : (
                  <>
                    <div>
                      <h2 id='borrow-duration' className='home-section-label borrow-label'>
                        {copy.howLong}
                      </h2>
                      <Choice
                        label={copy.howLong}
                        options={durations.map((d) => ({ id: String(d.expiry), label: d.label }))}
                        value={String(pickedExpiry)}
                        onChange={(id) => setExpiry(Number(id))}
                        testIdPrefix='borrow-duration'
                      />
                    </div>

                    {/* The terms in one card: the two you can change open a sheet, the rest are figures */}
                    <div className='borrow-terms' data-testid='borrow-summary'>
                      {option ? (
                        <button
                          type='button'
                          className='borrow-terms__row'
                          aria-haspopup='dialog'
                          data-testid='borrow-terms-collateral'
                          onClick={() => {
                            hapticLight()
                            setSheet('collateral')
                          }}
                        >
                          <span className='borrow-terms__label'>{copy.lock}</span>
                          <span className='borrow-terms__value cx-num'>
                            {bitcoin(lockSats ?? option.lockSats)}
                            {ncl.walletSpotCents > 0 ? (
                              <span className='borrow-row__usd'>
                                {' '}
                                ·{' '}
                                {dollars(
                                  Math.round((Number(lockSats ?? option.lockSats) / 1e8) * ncl.walletSpotCents),
                                  false,
                                )}
                              </span>
                            ) : null}
                            <Glyph name='chevronRight' size={18} strokeWidth={2} />
                          </span>
                        </button>
                      ) : null}
                      {canChooseGains || isCapped ? (
                        <button
                          type='button'
                          className='borrow-terms__row'
                          aria-haspopup='dialog'
                          disabled={!canChooseGains}
                          data-testid='borrow-terms-upside'
                          onClick={() => {
                            hapticLight()
                            setSheet('upside')
                          }}
                        >
                          <span className='borrow-terms__label'>{copy.upside}</span>
                          <span className='borrow-terms__value'>
                            {isCapped && strike2 !== null
                              ? fill(copy.cappedAt, { price: dollars(strike2, false) })
                              : copy.allUpside}
                            {canChooseGains ? <Glyph name='chevronRight' size={18} strokeWidth={2} /> : null}
                          </span>
                        </button>
                      ) : null}
                      <div className='borrow-terms__row borrow-terms__row--figure'>
                        <span className='borrow-terms__label'>{copy.apr}</span>
                        <span className='borrow-terms__value cx-num' data-testid='borrow-apr'>
                          {option ? percent(preview ? preview.simpleApr : option.apr) : '—'}
                        </span>
                      </div>
                      <div className='borrow-terms__row borrow-terms__row--figure'>
                        <span className='borrow-terms__label'>{copy.youRepay}</span>
                        <span className='borrow-terms__value cx-num' data-testid='borrow-repay'>
                          {repayCents !== null && pickedExpiry !== null
                            ? fill(copy.repayBy, { usd: dollars(repayCents), date: dayShort(pickedExpiry) })
                            : '—'}
                        </span>
                      </div>
                    </div>
                  </>
                )}
              </section>
            </div>
          </div>
        </Padded>
      </Content>
      {foot ? <ButtonsOnBottom className='borrow-foot'>{foot}</ButtonsOnBottom> : null}
      <SheetModal isOpen={sheet === 'collateral'} onClose={() => setSheet(null)} labelledBy='borrow-lock'>
        <div className='borrow-sheet' data-testid='borrow-collateral-sheet'>
          <h2 id='borrow-lock' className='advance-review__title'>
            {copy.lock}
          </h2>
          {/* Each amount says what it buys: the rate, and how far Bitcoin can fall
              before the locked Bitcoin all goes to repaying the loan (Strike 1) */}
          <div
            className='borrow-rows'
            role='radiogroup'
            aria-labelledby='borrow-lock'
            onKeyDown={(event) => {
              const step =
                event.key === 'ArrowDown' || event.key === 'ArrowRight'
                  ? 1
                  : event.key === 'ArrowUp' || event.key === 'ArrowLeft'
                    ? -1
                    : 0
              if (!step) return
              event.preventDefault()
              const next = (picked + step + options.length) % options.length
              hapticSubtle()
              setRank(next)
              event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="radio"]')[next]?.focus()
            }}
          >
            {options.map((o, i) => {
              const on = i === picked
              const sats = on && lockSats ? lockSats : o.lockSats
              const strike1 = Number(o.entry.series.strike1)
              const spot = ncl.walletSpotCents
              const drop = spot > 0 ? Math.round((1 - strike1 / spot) * 100) : null
              return (
                <button
                  key={o.entry.series.seriesId}
                  type='button'
                  role='radio'
                  aria-checked={on}
                  tabIndex={on ? 0 : -1}
                  className='borrow-row'
                  data-testid={`borrow-lock-${i}`}
                  onClick={() => {
                    hapticSubtle()
                    setRank(i)
                  }}
                >
                  <span className='borrow-row__dot' aria-hidden='true' />
                  <span className='borrow-row__main'>
                    <span className='borrow-row__title cx-num'>
                      {bitcoin(sats)}
                      {spot > 0 ? (
                        <span className='borrow-row__usd'>
                          {' '}
                          · {dollars(Math.round((Number(sats) / 1e8) * spot), false)}
                        </span>
                      ) : null}
                    </span>
                    <span className='borrow-row__sub cx-num'>
                      {fill(drop !== null && drop > 0 ? copy.coversDrop : copy.covers, {
                        price: dollars(strike1, false),
                        pct: drop ?? 0,
                      })}
                    </span>
                  </span>
                  <span className='borrow-row__rate'>
                    <span className='borrow-row__apr cx-num'>{percent(on && preview ? preview.simpleApr : o.apr)}</span>
                    <span className='borrow-row__sub'>{copy.apr}</span>
                  </span>
                </button>
              )
            })}
          </div>
          <div className='borrow-explain' data-testid='borrow-collateral-explain'>
            <p>{copy.collateralExplain}</p>
            <p>{copy.collateralMore}</p>
          </div>
          <Button label={copy.done} onClick={() => setSheet(null)} testId='borrow-collateral-done' />
        </div>
      </SheetModal>
      <SheetModal isOpen={sheet === 'upside'} onClose={() => setSheet(null)} labelledBy='borrow-gains'>
        <div className='borrow-sheet' data-testid='borrow-upside-sheet'>
          <svg className='predict-intro__art' viewBox='0 0 320 112' aria-hidden='true'>
            <polygon className='advance-art__given' points='200,54 320,8 320,54' />
            <line className='predict-chart__close' x1='200' x2='200' y1='0' y2='112' />
            <path className='advance-art__all' d='M0,104 L70,104 L320,8' />
            <path className='advance-art__cap' d='M0,104 L70,104 L200,54 L320,54' />
          </svg>
          <p className='advance-art__legend'>
            <span>
              <i className='advance-art__key advance-art__key--all' />
              {copy.allUpside}
            </span>
            <span>
              <i className='advance-art__key' />
              {copy.capped}
            </span>
            <span>
              <i className='advance-art__key advance-art__key--given' />
              {copy.givenToDesk}
            </span>
          </p>
          <h2 id='borrow-gains' className='borrow-sheet__title'>
            {copy.gainsHeading}
          </h2>
          {canChooseGains ? (
            // The deployed Get dollars upside choice, call for call
            <div className='predict-calls' role='radiogroup' aria-labelledby='borrow-gains'>
              {(
                [
                  {
                    id: 'all',
                    on: !isCapped,
                    label: copy.allUpside,
                    glyph: 'trendUp',
                    apr: aprOf(uncappedOptions),
                  },
                  {
                    id: 'cap',
                    on: isCapped,
                    label:
                      capRise !== null
                        ? fill(copy.capRise, { pct: capRise })
                        : fill(copy.capAt, { price: shortPrice(strike2 ?? BigInt(0)) }),
                    glyph: 'lock',
                    apr: aprOf(cappedOptions),
                  },
                ] as const
              ).map((call) => (
                <button
                  key={call.id}
                  type='button'
                  role='radio'
                  aria-checked={call.on}
                  className='predict-call'
                  disabled={ncl.busy}
                  data-testid={`borrow-gains-${call.id}`}
                  onClick={() => {
                    hapticLight()
                    setCapped(call.id === 'cap')
                  }}
                >
                  <Glyph name={call.glyph} size={18} strokeWidth={2} />
                  {call.label}
                  {call.apr ? <span className='predict-call__mult'>{call.apr}</span> : null}
                </button>
              ))}
            </div>
          ) : null}
          {strike2 !== null && selection.uncapped && selection.capped ? (
            <div className='borrow-explain' data-testid='borrow-upside-explain'>
              <p>
                {fill(copy.capExplain, {
                  cap: dollars(strike2, false),
                  all: percent(selection.uncapped.apr),
                  capped: percent(selection.capped.apr),
                })}
              </p>
              {/* One closing price past the cap shows what the cap costs in dollars */}
              <div className='advance-compare' role='table' aria-label={copy.capExampleLabel}>
                <div className='advance-compare__row advance-compare__head' role='row'>
                  <span role='columnheader'>{copy.endsAt}</span>
                  <span role='columnheader'>{copy.allUpside}</span>
                  <span role='columnheader'>{copy.capped}</span>
                </div>
                <div className='advance-compare__row' role='row'>
                  <span role='cell'>{dollars(exampleCents, false)}</span>
                  <span role='cell'>
                    {dollars(
                      Math.round(
                        backAt(
                          selection.uncapped.lockSats,
                          selection.uncapped.entry.series.strike1,
                          BigInt(0),
                          exampleCents,
                        ),
                      ),
                      false,
                    )}
                  </span>
                  <span role='cell'>
                    {dollars(
                      Math.round(
                        backAt(selection.capped.lockSats, selection.capped.entry.series.strike1, strike2, exampleCents),
                      ),
                      false,
                    )}
                  </span>
                </div>
              </div>
              <p>{copy.capEarlyNote}</p>
            </div>
          ) : null}
          <Button label={copy.done} onClick={() => setSheet(null)} testId='borrow-upside-done' />
        </div>
      </SheetModal>
    </>
  )
}
