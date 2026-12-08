import { useContext, useMemo, useRef, useState } from 'react'
import Button from '../../../components/Button'
import ButtonsOnBottom from '../../../components/ButtonsOnBottom'
import Content from '../../../components/Content'
import Padded from '../../../components/Padded'
import Glyph from '../../../icons/Glyph'
import { prettyFiatAmount } from '../../../lib/format'
import { hapticLight, hapticSubtle } from '../../../lib/haptics'
import type { FlowPicks, OptionFlow, SurfacePoint } from '../../../lib/sovereign/adapter'
import type { SovereignWalletConfig } from '../../../lib/sovereign/config'
import type { EarnProtectTab } from '../../../lib/sovereign/tab'
import { Currencies } from '../../../lib/types'
import { ConfigContext } from '../../../providers/config'
import { FiatContext } from '../../../providers/fiat'
import { WalletContext } from '../../../providers/wallet'
import ChipPopover from './ChipPicker'
import { useOptionsTranslation } from './english'
import { formatExpiryShort, formatOptionBtc, formatShare, formatUsdCents } from './format'
import { estimate, isEarnFlow, shortfall, templateParts, type DealSnapshot, type Market, type StepKind } from './model'

export type OptionsTab = EarnProtectTab

interface ComposerProps {
  tab: OptionsTab
  flow: OptionFlow
  picks: FlowPicks
  config: SovereignWalletConfig
  spotCents: number | null
  surface: SurfacePoint[] | null
  surfaceUnavailable: boolean
  nowSec: number
  desktop: boolean
  onTab: (tab: OptionsTab) => void
  onFlow: (flow: 'cap' | 'carry') => void
  onPicks: (next: FlowPicks) => void
  onReview: (snapshot: DealSnapshot) => void
  onHow: () => void
}

const DAY = 86_400

/**
 * The whole contract as one sentence: each term in it is highlighted and opens its
 * choices in place, and what it pays or costs updates under it as you change them.
 * Nothing is sent until the person asks to see the deal and then for a firm price.
 */
export default function Composer({
  tab,
  flow,
  picks,
  config,
  spotCents,
  surface,
  surfaceUnavailable,
  nowSec,
  desktop,
  onTab,
  onFlow,
  onPicks,
  onReview,
  onHow,
}: ComposerProps) {
  const { config: walletConfig } = useContext(ConfigContext)
  const { toFiat } = useContext(FiatContext)
  const { availableBalance, balance, balanceBreakdown } = useContext(WalletContext)
  const { language, t } = useOptionsTranslation()
  const [open, setOpen] = useState<StepKind | null>(null)
  const anchor = useRef<HTMLElement | null>(null)
  const stage = useRef<HTMLDivElement | null>(null)

  const earn = isEarnFlow(flow)
  const unit = walletConfig.unit
  const btc = (sats: bigint | number) => formatOptionBtc(sats, unit)
  const showFiat = walletConfig.currency !== Currencies.BTC && toFiat(100_000_000) > 0
  const money = (sats: bigint | number) =>
    showFiat ? prettyFiatAmount(toFiat(Number(sats)), walletConfig.currency, { maximumFractionDigits: 0 }) : btc(sats)

  // A minute is fine enough for prices quoted per day.
  const minute = nowSec - (nowSec % 60)
  const market: Market = useMemo(() => ({ spotCents, surface, now: minute }), [minute, spotCents, surface])
  const est = useMemo(() => estimate(flow, picks, market), [flow, market, picks])
  const terms = est.terms
  const live = spotCents !== null && Boolean(surface && surface.length > 0)

  const min = config.profile.collateralMin
  const max = config.profile.collateralMax
  const spend = earn ? picks.amount : (est.premium ?? 0n)
  const short = shortfall(t, spend, balance, availableBalance, balanceBreakdown, (s) => btc(s))
  // Outside the desk's range the deal cannot exist; short of funds it can still be looked at,
  // and the firm price waits until the Bitcoin is there.
  const rangeError =
    picks.amount < min
      ? t('sovereign.amountBelowMin', { min: btc(min) })
      : picks.amount > max
        ? t('sovereign.amountAboveMax', { max: btc(max) })
        : ''
  const amountError = rangeError || short

  // Each term of the sentence: its value, the short tag beside it, and what it is called for a screen reader.
  const days = Math.max(1, Math.round((terms.expiry - minute) / DAY))
  const pctTag = (pct: number, up: boolean) => (pct === 0 ? t('sovereign.tagToday') : `${up ? '+' : '−'}${pct}%`)
  const chips: Record<string, { value: string; tag: string; label: string; step: StepKind }> = {
    amount: {
      value: btc(picks.amount),
      tag: '',
      label: earn ? t('sovereign.chipAmountEarn') : t('sovereign.chipAmountProtect'),
      step: 'amount',
    },
    date: {
      value: formatExpiryShort(terms.expiry, language),
      tag: t('sovereign.tagDays', { days }),
      label: t('sovereign.chipDate'),
      step: 'date',
    },
    near: {
      value: live || spotCents !== null ? formatUsdCents(terms.strike) : pctTag(picks.near, flow === 'cap'),
      tag: pctTag(picks.near, flow === 'cap'),
      label:
        flow === 'cap'
          ? t('sovereign.chipCap')
          : flow === 'carry'
            ? t('sovereign.chipStartEarn')
            : t('sovereign.chipStartProtect'),
      step: 'near',
    },
    far: {
      value: spotCents !== null ? formatUsdCents(terms.floor) : `−${picks.far}%`,
      tag: picks.far >= 50 ? t('sovereign.tagHalf') : `−${picks.far}%`,
      label: flow === 'carry' ? t('sovereign.chipStopEarn') : t('sovereign.chipStopProtect'),
      step: 'far',
    },
  }
  const template =
    flow === 'cap' ? t('sovereign.sayCap') : flow === 'carry' ? t('sovereign.sayCarry') : t('sovereign.sayProtect')

  const sentence = templateParts(template).map((part) => {
    if (part.text !== undefined) return <span key={part.key}>{part.text}</span>
    const chip = chips[part.slot!]
    if (!chip) return null
    const on = open === chip.step
    return (
      <button
        key={part.key}
        type='button'
        className='sovereign-chip'
        aria-haspopup='dialog'
        aria-expanded={on}
        aria-label={t('sovereign.chipChange', {
          label: chip.label,
          value: chip.tag ? `${chip.value} (${chip.tag})` : chip.value,
        })}
        data-testid={`sovereign-term-${part.slot}`}
        onClick={(event) => {
          hapticSubtle()
          anchor.current = event.currentTarget
          setOpen(on ? null : chip.step)
        }}
      >
        <span className='sovereign-chip__v'>{chip.value}</span>
        {chip.tag ? <small className='sovereign-chip__tag'>{chip.tag}</small> : null}
        <Glyph name={on ? 'chevronUp' : 'chevronDown'} size={14} strokeWidth={2.2} className='sovereign-chip__caret' />
      </button>
    )
  })

  const review = () => {
    hapticLight()
    setOpen(null)
    onReview({
      flow,
      picks,
      terms,
      indicative: est.premium !== null ? { premium: est.premium, vol: est.vol ?? 0 } : null,
      spotCents,
      surfaceUnavailable,
      createdAt: Math.floor(Date.now() / 1000),
    })
  }

  // What it pays or costs right now, and in one line what that means on the date.
  const date = formatExpiryShort(terms.expiry, language)
  const premium = est.premium
  const readout = (
    <div className='sovereign-read' aria-live='polite' data-testid='sovereign-readout'>
      <p className='predict-field__label'>{earn ? t('sovereign.readEarn') : t('sovereign.readProtect')}</p>
      {premium !== null ? (
        <>
          <p className='sovereign-read__hero' data-testid='sovereign-estimate'>
            <b>{money(premium)}</b>
            <span>{earn ? t('sovereign.heroEarn') : t('sovereign.heroProtect')}</span>
          </p>
          <p className='sovereign-read__meta'>
            {earn
              ? t('sovereign.metaEarn', {
                  amount: btc(premium),
                  pct: formatShare(est.share ?? 0),
                  days: est.days ?? picks.days,
                })
              : t('sovereign.metaProtect', {
                  amount: btc(premium),
                  pct: formatShare((Number(premium) / Number(terms.notional)) * 100),
                  max: btc(terms.collateral),
                })}
          </p>
          <p className='sovereign-read__cue'>
            {flow === 'cap'
              ? t('sovereign.cueCap', { strike: formatUsdCents(terms.strike), date, amount: btc(terms.collateral) })
              : flow === 'carry'
                ? t('sovereign.cueCarry', {
                    strike: formatUsdCents(terms.strike),
                    floor: formatUsdCents(terms.floor),
                    date,
                    amount: btc(terms.collateral),
                  })
                : t('sovereign.cueProtect', { amount: btc(terms.notional), floor: formatUsdCents(terms.floor) })}
          </p>
        </>
      ) : (
        <p className='sovereign-read__hero sovereign-read__hero--wait' data-testid='sovereign-estimate'>
          <span>{surfaceUnavailable ? t('sovereign.estimateUnavailable') : t('sovereign.readWaiting')}</span>
        </p>
      )}
    </div>
  )

  const note = amountError ? (
    <p className='predict-estimate predict-estimate--error' role='alert' data-testid='sovereign-amount-error'>
      {amountError}
    </p>
  ) : !config.rfqReady ? (
    <p className='predict-estimate' data-testid='sovereign-indicative-disabled-note'>
      {t('sovereign.previewDealNote')}
    </p>
  ) : (
    <p className='predict-estimate'>{t('sovereign.readNote')}</p>
  )
  const cta = (
    <Button
      label={t('sovereign.seeDeal')}
      disabled={Boolean(rangeError)}
      onClick={review}
      testId='sovereign-see-deal'
    />
  )

  const facts = earn
    ? [
        [t('sovereign.factHeldTitle'), t('sovereign.factHeld')],
        [t('sovereign.factNoCallsTitle'), t('sovereign.factNoCalls')],
        [t('sovereign.factPaidTitle'), t('sovereign.factPaid')],
      ]
    : [
        [t('sovereign.factKeepTitle'), t('sovereign.factKeep')],
        [t('sovereign.factOnePriceTitle'), t('sovereign.factOnePrice')],
        [t('sovereign.factLockedTitle'), t('sovereign.factLocked')],
      ]

  const composer = (
    <div className='sovereign-wrap sovereign-composer' data-testid='sovereign-screen'>
      {config.configWarning === 'backup_key_conflict' ? (
        <p className='sovereign-notice sovereign-notice--warn' role='alert' data-testid='sovereign-config-warning'>
          {t('sovereign.backupKeyConflict')}
        </p>
      ) : !config.rfqReady ? (
        <p className='predict-status sovereign-status' role='status' data-testid='sovereign-preview-banner'>
          <span className='predict-tag'>{t('sovereign.previewTag')}</span>
          {t('sovereign.previewStatus')}
        </p>
      ) : null}

      {/* a desktop window switches between them in the sidebar */}
      {desktop ? null : (
        <div className='predict-calls sovereign-tabs' role='radiogroup' aria-label={t('sovereign.title')}>
          {(['earn', 'protect'] as const).map((id) => (
            <button
              key={id}
              type='button'
              role='radio'
              aria-checked={tab === id}
              className='predict-call'
              data-testid={`sovereign-tab-${id}`}
              onClick={() => {
                hapticSubtle()
                setOpen(null)
                onTab(id)
              }}
            >
              <Glyph name={id === 'earn' ? 'layers' : 'shield'} size={18} strokeWidth={2} />
              {id === 'earn' ? t('sovereign.tabEarn') : t('sovereign.tabProtect')}
            </button>
          ))}
        </div>
      )}

      <p className='sovereign-open'>
        {earn ? t('sovereign.openEarn') : t('sovereign.openProtect')}
        <button
          type='button'
          className='sovereign-open__how'
          aria-label={t('sovereign.howLink')}
          data-testid='sovereign-how-link'
          onClick={onHow}
        >
          <Glyph name='info' size={16} strokeWidth={2} />
        </button>
      </p>

      {earn ? (
        <div className='sovereign-strat' role='radiogroup' aria-label={t('sovereign.chooseStrategy')}>
          {(['cap', 'carry'] as const).map((id) => (
            <button
              key={id}
              type='button'
              role='radio'
              aria-checked={flow === id}
              data-testid={`sovereign-pick-${id}`}
              onClick={() => {
                hapticSubtle()
                setOpen(null)
                onFlow(id)
              }}
            >
              <Glyph name={id === 'cap' ? 'trendUp' : 'trendDown'} size={16} strokeWidth={2} />
              <span>{id === 'cap' ? t('sovereign.capTitle') : t('sovereign.carryTitle')}</span>
            </button>
          ))}
        </div>
      ) : null}

      <div className='sovereign-stage' ref={stage}>
        <h2 className='sovereign-sentence' data-testid='sovereign-sentence'>
          {sentence}
        </h2>
        {open ? (
          <ChipPopover
            desktop={desktop}
            anchor={anchor}
            stage={stage}
            chip={open}
            flow={flow}
            picks={picks}
            market={market}
            config={config}
            amountError={amountError}
            onPicks={onPicks}
            onClose={() => setOpen(null)}
          />
        ) : null}
      </div>

      {readout}

      {desktop ? (
        <>
          <div className='sovereign-read__act'>
            {cta}
            {note}
          </div>
          <div className='sovereign-facts'>
            {facts.map(([title, body]) => (
              <div key={title}>
                <b>{title}</b>
                <span>{body}</span>
              </div>
            ))}
          </div>
        </>
      ) : null}
    </div>
  )

  return (
    <>
      <Content className='sovereign-content'>
        <Padded>{composer}</Padded>
      </Content>
      {desktop ? null : (
        <ButtonsOnBottom>
          {note}
          {cta}
        </ButtonsOnBottom>
      )}
    </>
  )
}
