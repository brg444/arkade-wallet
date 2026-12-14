import { useContext, useEffect, useMemo, useState, type ReactNode } from 'react'
import Button from '../../../../components/Button'
import ButtonsOnBottom from '../../../../components/ButtonsOnBottom'
import Content from '../../../../components/Content'
import { AddBitcoinFoot, Choice, Notice } from '../../../../components/Contract'
import ErrorMessage from '../../../../components/Error'
import Padded from '../../../../components/Padded'
import SheetModal from '../../../../components/SheetModal'
import { Switch } from '@/components/ui/switch'
import Glyph from '../../../../icons/Glyph'
import { hapticLight } from '../../../../lib/haptics'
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

const withCommas = (text: string) => {
  const [whole, frac] = text.split('.')
  const grouped = (whole ?? '').replace(/\B(?=(\d{3})+(?!\d))/g, ',')
  return frac !== undefined ? `${grouped}.${frac}` : grouped
}

const parseCents = (text: string): bigint | null => {
  const clean = text.trim().replace(/[$,\s]/g, '')
  if (!/^\d+(\.\d{0,2})?$/.test(clean)) return null
  const value = Math.round(Number(clean) * 100)
  return Number.isSafeInteger(value) && value > 0 ? BigInt(value) : null
}

/** What the locked Bitcoin hands back on the due date, by Bitcoin's price then: nothing at or
 *  below the floor, then rising with the price, flat above a cap. Today's price is marked. */
function Payoff({
  lockSats,
  floor,
  cap,
  spot,
  date,
}: {
  lockSats: number
  floor: number
  cap: number
  spot: number
  date: string
}) {
  const W = 320
  const H = 84
  const top = 10
  const xMax = Math.max(spot * 1.8, cap ? cap * 1.15 : 0)
  const back = (p: number) => (p <= floor ? 0 : (lockSats / 1e8) * (Math.min(p, cap || Infinity) - floor))
  const yMax = back(xMax) || 1
  const x = (p: number) => (p / xMax) * W
  const y = (v: number) => H - 2 - (v / yMax) * (H - top - 2)
  const pts: [number, number][] = [
    [0, 0],
    [floor, 0],
    ...(cap && cap < xMax ? ([[cap, back(cap)]] as [number, number][]) : []),
    [xMax, back(xMax)],
  ]
  const line = pts.map(([p, v], i) => `${i ? 'L' : 'M'}${x(p).toFixed(1)},${y(v).toFixed(1)}`).join(' ')
  const pct = (p: number) => `${((p / xMax) * 100).toFixed(1)}%`
  const shortUsd = (cents: number) => `$${Math.round(cents / 100).toLocaleString('en-US')}`
  return (
    <figure className='borrow-payoff'>
      <div className='borrow-payoff__plot'>
        <svg viewBox={`0 0 ${W} ${H}`} preserveAspectRatio='none' aria-hidden='true'>
          <path className='borrow-payoff__area' d={`${line} L${W},${H} L0,${H} Z`} />
          <line className='borrow-payoff__floor' x1={x(floor)} x2={x(floor)} y1={0} y2={H} />
          {cap && cap < xMax ? <line className='borrow-payoff__cap' x1={x(cap)} x2={x(cap)} y1={0} y2={H} /> : null}
          <line className='borrow-payoff__today' x1={x(spot)} x2={x(spot)} y1={y(back(spot))} y2={H} />
          <path className='borrow-payoff__line' d={line} vectorEffect='non-scaling-stroke' />
        </svg>
        <span className='borrow-payoff__dot' style={{ left: pct(spot), top: `${(y(back(spot)) / H) * 100}%` }} />
      </div>
      <div className='borrow-payoff__scale cx-num' aria-hidden='true'>
        <span style={{ left: pct(floor) }}>{shortUsd(floor)}</span>
        <span className='borrow-payoff__now' style={{ left: pct(spot) }}>
          {copy.today} {shortUsd(spot)}
        </span>
        {cap && cap < xMax ? <span style={{ left: pct(cap) }}>{shortUsd(cap)}</span> : null}
      </div>
      <figcaption className='borrow-payoff__caption'>{fill(copy.comesBack, { date })}</figcaption>
    </figure>
  )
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

  const dueDay = pickedExpiry !== null ? dayShort(pickedExpiry) : ''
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
                  <span className='advance-amount__field' data-value={withCommas(ncl.amountInput) || '1,000'}>
                    <input
                      id='borrow-amount'
                      inputMode='decimal'
                      autoComplete='off'
                      value={withCommas(ncl.amountInput)}
                      placeholder='1,000'
                      size={1}
                      disabled={ncl.busy}
                      data-testid='borrow-amount'
                      onChange={(event) => ncl.setAmountInput(event.currentTarget.value.replace(/,/g, ''))}
                    />
                  </span>
                </p>
                <p className='predict-status' data-testid='borrow-hint'>
                  {deskLimits
                    ? fill(copy.upToDesk, { usd: dollars(deskMaxCents!, false) })
                    : maxFromBalance !== null
                      ? fill(copy.upTo, { usd: dollars(maxFromBalance, false), btc: bitcoin(spendableSats) })
                      : copy.toBorrow}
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

              <section className='borrow-ticket'>
                {!ncl.enabled ? (
                  <Notice testId='borrow-unavailable'>{copy.unavailable}</Notice>
                ) : durations.length === 0 ? (
                  <Notice testId='borrow-no-offers'>{copy.noOffers}</Notice>
                ) : (
                  <>
                    <Choice
                      label={copy.howLong}
                      options={durations.map((d) => ({ id: String(d.expiry), label: d.label }))}
                      value={String(pickedExpiry)}
                      onChange={(id) => setExpiry(Number(id))}
                      testIdPrefix='borrow-duration'
                    />

                    {/* The loan in one card: what you repay and when, the rate, and what your Bitcoin does on the due date */}
                    <div className='borrow-loan' data-testid='borrow-summary'>
                      <div className='borrow-loan__head'>
                        <div className='borrow-loan__repay'>
                          <span className='borrow-loan__label'>
                            {pickedExpiry !== null
                              ? fill(copy.repayOn, { date: dayShort(pickedExpiry) })
                              : copy.youRepay}
                          </span>
                          <span className='borrow-loan__figure cx-num' data-testid='borrow-repay'>
                            {repayCents !== null ? dollars(repayCents) : '—'}
                          </span>
                        </div>
                        <span className='borrow-loan__rate cx-num' data-testid='borrow-apr'>
                          {option
                            ? fill(copy.aprChip, { rate: percent(preview ? preview.simpleApr : option.apr) })
                            : '—'}
                        </span>
                      </div>
                      {option && lockSats !== null && ncl.walletSpotCents > 0 && pickedExpiry !== null ? (
                        <Payoff
                          lockSats={Number(lockSats)}
                          floor={Number(option.entry.series.strike1)}
                          cap={isCapped && strike2 !== null ? Number(strike2) : 0}
                          spot={ncl.walletSpotCents}
                          date={dayShort(pickedExpiry)}
                        />
                      ) : null}
                    </div>

                    {/* Collateral sets the rate: each option says what it costs and what it gets you */}
                    {option ? (
                      <div className='borrow-levers'>
                        <div className='borrow-levers__head'>
                          <h2 className='borrow-levers__title'>{copy.lock}</h2>
                          <button
                            type='button'
                            className='borrow-levers__more'
                            aria-haspopup='dialog'
                            aria-label={copy.howCollateral}
                            data-testid='borrow-terms-collateral'
                            onClick={() => {
                              hapticLight()
                              setSheet('collateral')
                            }}
                          >
                            <Glyph name='info' size={16} strokeWidth={2} />
                          </button>
                        </div>
                        <p className='borrow-levers__note'>{copy.moreCollateral}</p>
                        {options.length > 1 ? (
                          <Choice
                            cards
                            label={copy.lock}
                            options={options.map((o, i) => {
                              const sats = i === picked && lockSats ? lockSats : o.lockSats
                              return {
                                id: String(i),
                                label: bitcoin(sats),
                                sub: [
                                  ncl.walletSpotCents > 0
                                    ? dollars(Math.round((Number(sats) / 1e8) * ncl.walletSpotCents), false)
                                    : '',
                                  fill(copy.aprChip, {
                                    rate: percent(i === picked && preview ? preview.simpleApr : o.apr),
                                  }),
                                ]
                                  .filter(Boolean)
                                  .join(' · '),
                              }
                            })}
                            value={String(picked)}
                            onChange={(id) => setRank(Number(id))}
                            testIdPrefix='borrow-lock'
                          />
                        ) : (
                          <p className='borrow-levers__single cx-num'>{bitcoin(lockSats ?? option.lockSats)}</p>
                        )}
                        {canChooseGains && strike2 !== null ? (
                          <div className='borrow-cap'>
                            <button
                              type='button'
                              className='borrow-cap__text'
                              aria-haspopup='dialog'
                              data-testid='borrow-terms-upside'
                              onClick={() => {
                                hapticLight()
                                setSheet('upside')
                              }}
                            >
                              <span className='borrow-cap__title'>
                                {fill(copy.capGains, { price: dollars(strike2, false) })}
                                <Glyph name='info' size={15} strokeWidth={2} />
                              </span>
                              <span className='borrow-cap__sub cx-num'>
                                {isCapped ? copy.capOnSub : fill(copy.capOffSub, { rate: aprOf(cappedOptions) })}
                              </span>
                            </button>
                            <Switch
                              checked={isCapped}
                              onCheckedChange={() => {
                                hapticLight()
                                setCapped(!isCapped)
                              }}
                              aria-label={fill(copy.capGains, { price: dollars(strike2, false) })}
                              data-testid='borrow-cap-switch'
                              size='lg'
                            />
                          </div>
                        ) : null}
                      </div>
                    ) : null}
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
          <h2 id='borrow-lock' className='borrow-sheet__title'>
            {copy.collateralTitle}
          </h2>
          <div className='borrow-explain' data-testid='borrow-collateral-explain'>
            <p>{copy.collateralExplain}</p>
            <p>{fill(copy.collateralMore, { date: dueDay })}</p>
          </div>
          {/* Each collateral option: its rate, and the price under which none of it comes back */}
          <div
            className='advance-compare borrow-compare borrow-compare--collateral'
            role='table'
            aria-label={copy.lock}
          >
            <div className='advance-compare__row advance-compare__head' role='row'>
              <span role='columnheader'>{copy.lock}</span>
              <span role='columnheader'>{copy.rate}</span>
              <span role='columnheader'>{copy.nothingBelow}</span>
            </div>
            {options.map((o, i) => (
              <div
                key={o.entry.series.seriesId}
                className={i === picked ? 'advance-compare__row borrow-compare__on' : 'advance-compare__row'}
                role='row'
              >
                <span role='cell'>{bitcoin(i === picked && lockSats ? lockSats : o.lockSats)}</span>
                <span role='cell'>{percent(i === picked && preview ? preview.simpleApr : o.apr)}</span>
                <span role='cell'>{dollars(o.entry.series.strike1, false)}</span>
              </div>
            ))}
          </div>
          <p className='borrow-explain borrow-explain--last'>{copy.collateralEarly}</p>
          <Button label={copy.gotIt} onClick={() => setSheet(null)} testId='borrow-collateral-done' />
        </div>
      </SheetModal>
      <SheetModal isOpen={sheet === 'upside'} onClose={() => setSheet(null)} labelledBy='borrow-gains'>
        <div className='borrow-sheet' data-testid='borrow-upside-sheet'>
          <h2 id='borrow-gains' className='borrow-sheet__title'>
            {copy.capTitle}
          </h2>
          <svg
            className='predict-intro__art borrow-cap-art'
            viewBox='0 0 320 112'
            preserveAspectRatio='none'
            aria-hidden='true'
          >
            <polygon className='advance-art__given' points='200,54 320,8 320,54' />
            <line className='predict-chart__close' x1='200' x2='200' y1='0' y2='112' />
            <path className='advance-art__all' d='M0,104 L70,104 L320,8' />
            <path className='advance-art__cap' d='M0,104 L70,104 L200,54 L320,54' />
          </svg>
          <p className='advance-art__legend'>
            <span>
              <i className='advance-art__key advance-art__key--all' />
              {copy.noCap}
            </span>
            <span>
              <i className='advance-art__key' />
              {copy.withCap}
            </span>
            <span>
              <i className='advance-art__key advance-art__key--given' />
              {copy.givenToDesk}
            </span>
          </p>
          {strike2 !== null && selection.uncapped && selection.capped ? (
            <>
              <div className='borrow-explain' data-testid='borrow-upside-explain'>
                <p>
                  {fill(copy.capExplain, {
                    cap: dollars(strike2, false),
                    all: percent(selection.uncapped.apr),
                    capped: percent(selection.capped.apr),
                    date: dueDay,
                  })}
                </p>
              </div>
              {/* One price under the cap and one above it: what comes back either way */}
              <div className='advance-compare borrow-compare' role='table' aria-label={copy.capExampleLabel}>
                <div className='advance-compare__row advance-compare__head' role='row'>
                  <span role='columnheader'>{copy.endsAt}</span>
                  <span role='columnheader'>{copy.noCap}</span>
                  <span role='columnheader'>{copy.withCap}</span>
                </div>
                {[exampleCents].map((close) => (
                  <div key={close} className='advance-compare__row' role='row'>
                    <span role='cell'>{dollars(close, false)}</span>
                    <span role='cell'>
                      {dollars(
                        Math.round(
                          backAt(
                            selection.uncapped!.lockSats,
                            selection.uncapped!.entry.series.strike1,
                            BigInt(0),
                            close,
                          ),
                        ),
                        false,
                      )}
                    </span>
                    <span role='cell' className={close > Number(strike2) ? 'borrow-compare__less' : undefined}>
                      {dollars(
                        Math.round(
                          backAt(selection.capped!.lockSats, selection.capped!.entry.series.strike1, strike2, close),
                        ),
                        false,
                      )}
                    </span>
                  </div>
                ))}
              </div>
              <p className='borrow-explain borrow-explain--last'>{copy.capEarlyNote}</p>
            </>
          ) : null}
          <Button label={copy.gotIt} onClick={() => setSheet(null)} testId='borrow-upside-done' />
        </div>
      </SheetModal>
    </>
  )
}
