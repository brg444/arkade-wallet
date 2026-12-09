import { useState, type ReactNode } from 'react'
import Button from '../../../../components/Button'
import ButtonsOnBottom from '../../../../components/ButtonsOnBottom'
import Content from '../../../../components/Content'
import ErrorMessage from '../../../../components/Error'
import Padded from '../../../../components/Padded'
import SheetModal from '../../../../components/SheetModal'
import Glyph from '../../../../icons/Glyph'
import { prettyDate } from '../../../../lib/format'
import { hapticLight, hapticSubtle } from '../../../../lib/haptics'
import { translate } from '../../../../lib/i18n'
import type { CollateralAdvanceRequestParams } from '../../../../lib/usdc/collateralAdvance'
import { nextFridayExpirySec } from '../../../../lib/usdc/collateralAdvanceLive'
import { useTranslation } from '../../../../providers/language'
import { backAtEnd, btc, t } from './rows'
import { LTV_PRESETS, TENOR_PRESETS, type useAdvance } from './useAdvance'
import './Choose.css'

type Advance = ReturnType<typeof useAdvance>
type Picker = 'ltv' | 'term' | 'receive'

// English-only copy for this screen, as in the build before the shared contract flow.
const copy = {
  amountLabel: 'How much do you need?',
  amountHint: 'Up to ${max} per position for now',
  ltv: 'LTV',
  aboutLock: 'about {btc} · {usd}',
  term: 'Term',
  days: 'days',
  rateHeading: 'Want a lower rate? Cap your upside.',
  keepAllShort: 'All upside',
  keepAllSub: 'Whatever your Bitcoin is worth above the settled amount comes back to you.',
  capShort: 'Cap +60%',
  capSub: 'You give up gains above',
  andLock: 'and lock',
  less: 'less',
  capUnavailable: 'The capped option is not available at this LTV.',
  receiveAs: 'Receive as',
  lock: 'Bitcoin to lock',
  lockToday: '{usd} today',
  settled: 'Settled at maturity',
  settledSub: 'taken from your Bitcoin',
  capAt: 'Upside capped at',
  noCap: 'No cap',
  summaryCapSub: 'rises past that go to the desk',
  noCapSub: 'every rise is yours',
  lockVerb: 'Lock',
  receiveAtLeast: 'receive at least',
  receiveAbout: 'receive about',
  receive: 'receive',
  capHelpAria: 'What does capping your upside mean?',
  capHelpTitle: 'Capping your upside',
  capHelpBody:
    'At the end of the term, whatever your locked Bitcoin is worth above the amount settled at maturity comes back to you. A cap puts a ceiling on that: gains above the cap go to the desk, and in return you pay a lower rate.',
  capHelpLegendAll: 'All upside',
  capHelpLegendCap: 'Capped',
  capHelpLegendGiven: 'Given up',
  capHelpPrice: 'Bitcoin’s price',
  capHelpRate: 'Annual cost',
  capHelpToday: 'today',
  capHelpAtCap: 'the cap',
  capHelpFit:
    'A cap suits you if you don’t expect Bitcoin to rise more than 60% before maturity. If your Bitcoin ends up worth less than the settled amount, nothing comes back either way, and you keep the dollars.',
  capHelpDone: 'Got it',
}

const cents = (value: number) =>
  `$${value.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
const whole = (value: number) => `${value < 0 ? '-' : ''}$${Math.round(Math.abs(value)).toLocaleString('en-US')}`
const rate = (pct: number) => `${pct.toFixed(1)}%`

/** Get dollars: the amount, the cap-your-upside choice and the terms, with the estimate above the button. */
export default function Choose({ a, foot }: { a: Advance; foot: ReactNode }) {
  const { language } = useTranslation()
  const [openPicker, setOpenPicker] = useState<Picker | null>(null)
  const [capHelpOpen, setCapHelpOpen] = useState(false)

  const { uncappedOption, cappedOption, capped, spotCents, capLimitCents, requestParams, disclosure } = a
  const spot = spotCents ? spotCents / 100 : 0
  const collateralUsd = (request: CollateralAdvanceRequestParams) => (Number(request.collateralSats) / 1e8) * spot

  const cappedSaving =
    uncappedOption?.ok && cappedOption?.ok
      ? uncappedOption.request.collateralSats - cappedOption.request.collateralSats
      : null

  const capHelpRows =
    uncappedOption?.ok && cappedOption?.ok && spotCents && capLimitCents
      ? [
          { cents: spotCents, note: copy.capHelpToday },
          { cents: capLimitCents, note: copy.capHelpAtCap },
          { cents: Math.round((capLimitCents * 1.25) / 100) * 100, note: '' },
        ].map(({ cents, note }) => {
          const priceUsd = cents / 100
          const back = (request: CollateralAdvanceRequestParams) =>
            whole((backAtEnd(request, priceUsd) / 1e8) * priceUsd)
          return {
            price: whole(priceUsd),
            note,
            all: back(uncappedOption.request),
            cap: back(cappedOption.request),
          }
        })
      : []

  const receiveLabel = (mode: 'usdc' | 'btc') =>
    mode === 'usdc' ? translate(language, 'usdc.advanceDeliveryUsd') : translate(language, 'usdc.advanceDeliveryBtc')

  // What each LTV would ask you to lock, scaled from the quoted amount (or from the plain dollar value
  // before the first quote): an estimate until that LTV is quoted.
  const lockAt = (pct: number) => {
    const sats = requestParams
      ? (Number(requestParams.collateralSats) * a.ltvPct) / pct
      : a.usableTargetUsd && spot
        ? (a.usableTargetUsd / spot / (pct / 100)) * 1e8
        : 0
    return sats > 0 && spot
      ? copy.aboutLock.replace('{btc}', btc(Math.round(sats))).replace('{usd}', cents((sats / 1e8) * spot))
      : undefined
  }

  const pickerOptions: Record<Picker, { label: string; detail?: string; on: boolean; pick: () => void }[]> = {
    ltv: LTV_PRESETS.map((pct) => ({
      label: `${pct}%`,
      detail: lockAt(pct),
      on: a.ltvPct === pct,
      pick: () => a.setLtvPct(pct),
    })),
    term: TENOR_PRESETS.map((days) => ({
      label: `${days} ${copy.days}`,
      detail: prettyDate(nextFridayExpirySec(days), language),
      on: a.tenorDays === days,
      pick: () => a.setTenorDays(days),
    })),
    receive: (['usdc', 'btc'] as const).map((mode) => ({
      label: receiveLabel(mode),
      detail:
        mode === 'usdc'
          ? a.usdRail === 'arkade'
            ? t('dollars.receiveArkadeUsd')
            : t('dollars.receiveUsd')
          : t('dollars.receiveBtc'),
      on: a.payoutMode === mode,
      pick: () => a.pickPayoutMode(mode),
    })),
  }
  const pickerTitle: Record<Picker, string> = { ltv: copy.ltv, term: copy.term, receive: copy.receiveAs }

  const pickerRow = (picker: Picker, label: string, value: string, testId: string) => (
    <button
      type='button'
      className='predict-field'
      disabled={a.busy}
      data-testid={testId}
      onClick={() => {
        hapticLight()
        setOpenPicker(picker)
      }}
    >
      <span className='predict-field__label'>{label}</span>
      <span className='predict-field__value'>
        {value}
        <Glyph name='chevronRight' size={18} strokeWidth={2} />
      </span>
    </button>
  )

  // As before the shared contract flow: what stops the review shows under the amount.
  const chooseError = a.errorFor('choose')
  const inlineError = a.needsBitcoin ? '' : a.blocker || (!a.refused ? chooseError : '')

  const estimate =
    requestParams && disclosure
      ? `${copy.lockVerb} ${btc(requestParams.collateralSats)} (${whole(collateralUsd(requestParams))}) · ${
          disclosure.expectedUsdc !== null && a.usableTargetUsd
            ? a.promisesExactFloor
              ? `${copy.receiveAtLeast} ${whole(a.usableTargetUsd)}`
              : `${copy.receiveAbout} ${whole(disclosure.expectedUsdc)}`
            : `${copy.receive} ${btc(disclosure.btcAdvanceSats)}`
        }`
      : a.preview.status === 'loading'
        ? t('dollars.estimating')
        : ''

  return (
    <>
      <Content className='predict-content'>
        <Padded>
          <div className='predict-wrap advance-wrap' data-testid='collateral-advance-choose'>
            <div className='predict-layout'>
              <section className='predict-market' aria-labelledby='advance-amount-label'>
                <label id='advance-amount-label' htmlFor='advance-amount' className='advance-hero-label'>
                  {copy.amountLabel}
                </label>
                <p className='predict-price advance-amount'>
                  <span aria-hidden='true'>$</span>
                  <input
                    id='advance-amount'
                    inputMode='decimal'
                    autoComplete='off'
                    value={a.amountText}
                    placeholder='1,000'
                    disabled={a.busy}
                    data-testid='collateral-advance-amount'
                    onChange={(event) => a.setAmount(event.currentTarget.value)}
                  />
                </p>
                <p className='predict-status'>
                  <span className='predict-tag predict-tag--won'>USD</span>
                  {copy.amountHint.replace('{max}', a.maxAdvanceUsd.toLocaleString('en-US'))}
                </p>
                {inlineError ? (
                  <div data-testid='collateral-advance-error'>
                    <ErrorMessage error text={inlineError} />
                  </div>
                ) : null}
              </section>

              <section className='predict-ticket' aria-labelledby='advance-rate-title'>
                <div className='advance-title-row predict-ticket__title'>
                  <h2 id='advance-rate-title' className='home-section-label'>
                    {copy.rateHeading}
                  </h2>
                  <button
                    type='button'
                    className='advance-help-btn'
                    aria-label={copy.capHelpAria}
                    data-testid='collateral-advance-cap-help'
                    onClick={() => {
                      hapticLight()
                      setCapHelpOpen(true)
                    }}
                  >
                    <Glyph name='info' size={20} strokeWidth={2} />
                  </button>
                </div>
                <div className='predict-calls' role='radiogroup' aria-labelledby='advance-rate-title'>
                  {(
                    [
                      {
                        on: !capped,
                        option: uncappedOption,
                        label: copy.keepAllShort,
                        glyph: 'trendUp',
                        id: 'uncapped',
                      },
                      { on: capped, option: cappedOption, label: copy.capShort, glyph: 'lock', id: 'capped' },
                    ] as const
                  ).map((call) => (
                    <button
                      key={call.id}
                      type='button'
                      role='radio'
                      aria-checked={call.on}
                      className='predict-call'
                      disabled={a.busy || Boolean(call.option && !call.option.ok)}
                      data-testid={`collateral-advance-rate-${call.id}`}
                      onClick={() => {
                        hapticLight()
                        a.setCapped(call.id === 'capped')
                      }}
                    >
                      <Glyph name={call.glyph} size={18} strokeWidth={2} />
                      {call.label}
                      {call.option?.ok ? (
                        <span className='predict-call__mult'>
                          {rate(call.option.disclosure.impliedAnnualizedRatePct)}
                        </span>
                      ) : null}
                    </button>
                  ))}
                </div>
                <p className='advance-call-note' data-testid='collateral-advance-rate-note'>
                  {capped
                    ? cappedOption && !cappedOption.ok
                      ? copy.capUnavailable
                      : `${copy.capSub} ${whole(capLimitCents / 100)}${
                          cappedSaving !== null && cappedSaving > BigInt(0)
                            ? ` ${copy.andLock} ${btc(cappedSaving)} ${copy.less}`
                            : ''
                        }.`
                    : copy.keepAllSub}
                </p>
                <div className='predict-fields'>
                  {pickerRow('ltv', copy.ltv, `${a.ltvPct}%`, 'collateral-advance-ltv')}
                  {pickerRow(
                    'term',
                    copy.term,
                    `${a.tenorDays} ${copy.days} · ${prettyDate(a.expirySec, language)}`,
                    'collateral-advance-term',
                  )}
                  {pickerRow('receive', copy.receiveAs, receiveLabel(a.payoutMode), 'collateral-advance-receive')}
                </div>
                {/* What the choices above add up to: the Bitcoin locked in dollars, what is settled
                    from it at maturity, and the most it can be worth to you */}
                <div className='advance-summary' data-testid='collateral-advance-summary'>
                  <div className='advance-summary__row'>
                    <span className='advance-summary__label'>{copy.lock}</span>
                    <span className='advance-summary__value' data-testid='collateral-advance-lock'>
                      {requestParams ? btc(requestParams.collateralSats) : '—'}
                      {requestParams && spot ? (
                        <small>{copy.lockToday.replace('{usd}', cents(collateralUsd(requestParams)))}</small>
                      ) : null}
                    </span>
                  </div>
                  <div className='advance-summary__row'>
                    <span className='advance-summary__label'>{copy.settled}</span>
                    <span className='advance-summary__value' data-testid='collateral-advance-settled'>
                      {disclosure ? cents(disclosure.strikeUsd) : '—'}
                      {disclosure ? <small>{copy.settledSub}</small> : null}
                    </span>
                  </div>
                  <div className='advance-summary__row'>
                    <span className='advance-summary__label'>{copy.capAt}</span>
                    <span className='advance-summary__value' data-testid='collateral-advance-cap'>
                      {requestParams
                        ? requestParams.limitCents > 0 && spot
                          ? cents((collateralUsd(requestParams) * requestParams.limitCents) / 100 / spot)
                          : copy.noCap
                        : '—'}
                      {requestParams ? (
                        <small>{requestParams.limitCents > 0 ? copy.summaryCapSub : copy.noCapSub}</small>
                      ) : null}
                    </span>
                  </div>
                </div>
              </section>
            </div>
          </div>
        </Padded>
      </Content>
      <ButtonsOnBottom>
        {estimate ? (
          <p className='predict-estimate' data-testid='collateral-advance-estimate'>
            {estimate}
          </p>
        ) : null}
        {foot}
      </ButtonsOnBottom>

      <SheetModal isOpen={capHelpOpen} onClose={() => setCapHelpOpen(false)} labelledBy='advance-cap-help-title'>
        <div className='predict-intro' data-testid='collateral-advance-cap-help-sheet'>
          <svg className='predict-intro__art' viewBox='0 0 320 112' aria-hidden='true'>
            <polygon className='advance-art__given' points='200,54 320,8 320,54' />
            <line className='predict-chart__close' x1='200' x2='200' y1='0' y2='112' />
            <path className='advance-art__all' d='M0,104 L70,104 L320,8' />
            <path className='advance-art__cap' d='M0,104 L70,104 L200,54 L320,54' />
          </svg>
          <p className='advance-art__legend'>
            <span>
              <i className='advance-art__key advance-art__key--all' />
              {copy.capHelpLegendAll}
            </span>
            <span>
              <i className='advance-art__key' />
              {copy.capHelpLegendCap}
            </span>
            <span>
              <i className='advance-art__key advance-art__key--given' />
              {copy.capHelpLegendGiven}
            </span>
          </p>
          <h2 id='advance-cap-help-title' className='predict-intro__title'>
            {copy.capHelpTitle}
          </h2>
          <p className='predict-intro__body'>{copy.capHelpBody}</p>
          {capHelpRows.length > 0 && uncappedOption?.ok && cappedOption?.ok ? (
            <div className='advance-compare' role='table' aria-label={copy.capHelpTitle}>
              <div className='advance-compare__row advance-compare__head' role='row'>
                <span role='columnheader'>{copy.capHelpPrice}</span>
                <span role='columnheader'>{copy.capHelpLegendAll}</span>
                <span role='columnheader'>{copy.capHelpLegendCap}</span>
              </div>
              {capHelpRows.map((row) => (
                <div key={row.price} className='advance-compare__row' role='row'>
                  <span role='cell'>
                    {row.price}
                    {row.note ? <small>{row.note}</small> : null}
                  </span>
                  <span role='cell'>{row.all}</span>
                  <span role='cell'>{row.cap}</span>
                </div>
              ))}
              <div className='advance-compare__row' role='row'>
                <span role='cell'>{copy.capHelpRate}</span>
                <span role='cell'>{rate(uncappedOption.disclosure.impliedAnnualizedRatePct)}</span>
                <span role='cell' className='advance-compare__win'>
                  {rate(cappedOption.disclosure.impliedAnnualizedRatePct)}
                </span>
              </div>
            </div>
          ) : null}
          <p className='predict-note mt-3'>{copy.capHelpFit}</p>
          <div className='mt-4'>
            <Button
              label={copy.capHelpDone}
              onClick={() => {
                hapticLight()
                setCapHelpOpen(false)
              }}
              testId='collateral-advance-cap-help-done'
            />
          </div>
        </div>
      </SheetModal>

      <SheetModal isOpen={openPicker !== null} onClose={() => setOpenPicker(null)} labelledBy='advance-picker-title'>
        {openPicker ? (
          <>
            <h2 id='advance-picker-title' className='predict-sheet-title'>
              {pickerTitle[openPicker]}
            </h2>
            <div role='radiogroup' aria-labelledby='advance-picker-title' className='mt-2'>
              {pickerOptions[openPicker].map((option) => (
                <button
                  key={option.label}
                  type='button'
                  role='radio'
                  aria-checked={option.on}
                  className='predict-field'
                  data-testid={`collateral-advance-${openPicker}-option`}
                  onClick={() => {
                    hapticSubtle()
                    option.pick()
                    setOpenPicker(null)
                  }}
                >
                  <span className='predict-field__value'>{option.label}</span>
                  <span className='predict-field__label'>
                    {option.detail}
                    {option.on ? <Glyph name='check' size={18} strokeWidth={2.25} /> : null}
                  </span>
                </button>
              ))}
            </div>
          </>
        ) : null}
      </SheetModal>
    </>
  )
}
