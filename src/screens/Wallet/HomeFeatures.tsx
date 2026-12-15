import { useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { isEnded, t } from '../../components/Contract'
import TokenLogo from '../../components/TokenLogo'
import Glyph, { type GlyphName } from '../../icons/Glyph'
import { useReducedMotion } from '../../hooks/useReducedMotion'
import { prettyFiatAmount, prettyNumber } from '../../lib/format'
import { hapticLight } from '../../lib/haptics'
import { getPredictConfig, type PredictKind } from '../../lib/predict/constants'
import type { PredictMarketSnapshot } from '../../lib/predict/marketFeed'
import { formatCountdown, predictMultiplier, predictPayout, upcomingWindows } from '../../lib/predict/pricing'
import { setEarnProtectTab, type EarnProtectTab } from '../../lib/sovereign/tab'
import { Currencies } from '../../lib/types'
import { OperatorContext } from '../../providers/operator'
import { ConfigContext } from '../../providers/config'
import { FiatContext } from '../../providers/fiat'
import { useTranslation } from '../../providers/language'
import { NavigationContext, Pages } from '../../providers/navigation'
import type { useHomeContracts } from './HomeContracts'
import { formatShare } from './Sovereign/format'
import './HomeFeatures.css'

type Contracts = ReturnType<typeof useHomeContracts>

const ROTATE_MS = 3_500
const POLL_MS = 15_000
const SAMPLE_SATS = 100_000

const clock = (unixSec: number) =>
  new Date(unixSec * 1000).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })

/** Open contracts per feature, from the same rows the contracts list uses. */
export const openCount = (contracts: Contracts, feature: string) =>
  contracts.rows.filter((row) => row.id.startsWith(`${feature}:`) && !isEnded(row.status)).length

function Header({
  title,
  onOpen,
  tag,
  tagTestId,
}: {
  title: string
  onOpen?: () => void
  tag?: string
  tagTestId?: string
}) {
  return (
    <div className='home-section__header'>
      {onOpen ? (
        <button type='button' className='feature-home__heading' onClick={onOpen}>
          <h2 className='home-section-label'>{title}</h2>
          <Glyph name='chevronRight' size={18} strokeWidth={2} />
        </button>
      ) : (
        <h2 className='home-section-label'>{title}</h2>
      )}
      {tag ? (
        <span className='feature-home__tag' data-testid={tagTestId}>
          {tag}
        </span>
      ) : null}
    </div>
  )
}

function Row({
  icon,
  coin,
  title,
  line,
  lineKey,
  right,
  onOpen,
  testId,
}: {
  icon?: GlyphName
  coin?: boolean
  title: string
  line: string
  lineKey?: string
  right: ReactNode
  onOpen: () => void
  testId: string
}) {
  const reduceMotion = useReducedMotion()
  return (
    <button type='button' className='feature-home focusable' onClick={onOpen} data-testid={testId}>
      {coin ? (
        <span className='feature-home__coin' aria-hidden='true'>
          <TokenLogo ticker='BTC' />
        </span>
      ) : (
        <span className='feature-home__well' aria-hidden='true'>
          <Glyph name={icon!} size={20} strokeWidth={2} />
        </span>
      )}
      <span className='feature-home__text'>
        <span className='feature-home__title'>{title}</span>
        <span
          key={lineKey}
          className={lineKey && !reduceMotion ? 'feature-home__line feature-home__line--rotate' : 'feature-home__line'}
        >
          {line}
        </span>
      </span>
      {right}
    </button>
  )
}

const Chevron = () => <Glyph name='chevronRight' size={18} strokeWidth={2} className='feature-home__chev' />

/** Predict: the next close you can still call, what a call pays, and a countdown. */
export function PredictHome({ open }: { open: number }) {
  const { operatorInfo } = useContext(OperatorContext)
  const { config } = useContext(ConfigContext)
  const { fromFiat, toFiat } = useContext(FiatContext)
  const { navigate } = useContext(NavigationContext)
  const { t: tr } = useTranslation()
  const [nowSec, setNowSec] = useState(() => Math.floor(Date.now() / 1000))
  const [market, setMarket] = useState<PredictMarketSnapshot | null>(null)
  const [side, setSide] = useState<PredictKind>(2)
  const samples = useRef<PredictMarketSnapshot['samples']>([])
  const oraclePricesUrl = getPredictConfig(operatorInfo.network, operatorInfo.url || undefined).oraclePricesUrl

  useEffect(() => {
    const id = setInterval(() => {
      if (document.visibilityState !== 'hidden') setNowSec(Math.floor(Date.now() / 1000))
    }, 1_000)
    return () => clearInterval(id)
  }, [])

  useEffect(() => {
    let active = true
    const controller = new AbortController()
    const poll = async () => {
      if (document.visibilityState === 'hidden') return
      const { fetchPredictMarket } = await import('../../lib/predict/marketFeed')
      if (!active) return
      const next = await fetchPredictMarket(oraclePricesUrl, samples.current, controller.signal).catch(() => null)
      if (!active || !next) return
      samples.current = next.samples
      setMarket(next)
    }
    void poll()
    const id = setInterval(() => void poll(), POLL_MS)
    const onVisible = () => {
      if (document.visibilityState === 'visible') void poll()
    }
    document.addEventListener('visibilitychange', onVisible)
    return () => {
      active = false
      controller.abort()
      clearInterval(id)
      document.removeEventListener('visibilitychange', onVisible)
    }
  }, [oraclePricesUrl])

  useEffect(() => {
    const id = setInterval(() => {
      if (document.visibilityState !== 'hidden') setSide((s) => (s === 2 ? 3 : 2))
    }, ROTATE_MS)
    return () => clearInterval(id)
  }, [])

  const next = upcomingWindows(nowSec, 1)[0] ?? 0

  const payouts = useMemo(() => {
    if (!market || !next || !market.priceCents) return null
    const years = Math.max(60, next - Math.floor(Date.now() / 1000)) / (365.25 * 86_400)
    const fiat = config.currency !== Currencies.BTC && toFiat(100_000_000) > 0
    const stakeSats = BigInt(Math.max(1, Math.round(fiat ? fromFiat(100) : SAMPLE_SATS)))
    const label = (sats: bigint) =>
      fiat
        ? prettyFiatAmount(toFiat(Number(sats)), config.currency, { maximumFractionDigits: 0 })
        : `${prettyNumber(Number(sats))} sats`
    const pays = (kind: PredictKind) => {
      const multiplier = predictMultiplier({
        kind,
        spotCents: market.priceCents,
        lineCents: market.priceCents,
        years,
        vol: market.vol,
      })
      return multiplier == null ? null : label(predictPayout(stakeSats, multiplier))
    }
    return { stake: label(stakeSats), 2: pays(2), 3: pays(3) }
  }, [market, next, config.currency, toFiat, fromFiat])

  // A side the desk would not quote drops out of the rotation.
  const shown: PredictKind | null = payouts
    ? payouts[side]
      ? side
      : payouts[side === 2 ? 3 : 2]
        ? side === 2
          ? 3
          : 2
        : null
    : null
  const line =
    payouts && shown
      ? t(shown === 2 ? 'contract.homeIfHigher' : 'contract.homeIfLower', {
          stake: payouts.stake,
          payout: payouts[shown]!,
        })
      : t('contract.homePredictNext', { time: next ? clock(next) : '—' })

  const go = () => {
    hapticLight()
    navigate(Pages.Predict)
  }
  return (
    <section className='home-section'>
      <Header
        title={tr('predict.title')}
        tag={open ? t('contract.homeOpenTag', { count: open }) : undefined}
        tagTestId='home-predict-active'
      />
      <Row
        coin
        title={t('contract.homePredictMarket')}
        line={line}
        lineKey={String(shown ?? 'next')}
        right={<span className='feature-home__count cx-num'>{next ? formatCountdown(next - nowSec) : ''}</span>}
        onOpen={go}
        testId='home-action-predict'
      />
    </section>
  )
}

/** Earn and Protect: one row each, Earn with today's best rate from the cached preview. */
export function EarnProtectHome({
  earn,
  protect,
  openEarn,
  openProtect,
}: {
  earn: boolean
  protect: boolean
  openEarn: number
  openProtect: number
}) {
  const { navigate } = useContext(NavigationContext)
  const { t: tr } = useTranslation()
  const [shareHi, setShareHi] = useState<number | null>(null)

  useEffect(() => {
    if (!earn) return
    let active = true
    void Promise.all([import('../../lib/sovereign/adapter'), import('./Sovereign/model')])
      .then(async ([adapter, model]) => {
        const snap = await adapter.fetchCachedDeribitPreview()
        if (!active || snap.spotCents === null || !snap.points) return
        const market = { spotCents: snap.spotCents, surface: snap.points, now: Math.floor(Date.now() / 1000) }
        const shares = (['cap', 'carry'] as const)
          .map((flow) => model.estimate(flow, { ...model.defaultPicks(flow, 0n), days: 30 }, market).share)
          .filter((v): v is number => typeof v === 'number' && Number.isFinite(v) && v > 0)
        if (shares.length > 0) setShareHi(Math.max(...shares))
      })
      .catch(() => undefined)
    return () => {
      active = false
    }
  }, [earn])

  const go = (tab: EarnProtectTab) => () => {
    hapticLight()
    setEarnProtectTab(tab)
    navigate(Pages.Sovereign)
  }
  const right = (count: number) =>
    count ? <span className='feature-home__tag'>{t('contract.homeOpenTag', { count })}</span> : <Chevron />

  return (
    <section className='home-section'>
      <Header title={t('contract.homeEarnProtect')} />
      <div className='feature-home__rows'>
        {earn ? (
          <Row
            icon='layers'
            title={tr('sovereign.tabEarn')}
            line={shareHi !== null ? t('contract.homeEarnLine', { hi: formatShare(shareHi) }) : t('contract.tileEarn')}
            right={right(openEarn)}
            onOpen={go('earn')}
            testId='home-action-earn'
          />
        ) : null}
        {protect ? (
          <Row
            icon='shield'
            title={tr('sovereign.tabProtect')}
            line={t('contract.tileProtect')}
            right={right(openProtect)}
            onOpen={go('protect')}
            testId='home-action-protect'
          />
        ) : null}
      </div>
    </section>
  )
}

export function DollarsHome({ open }: { open: number }) {
  const { navigate } = useContext(NavigationContext)
  const { t: tr } = useTranslation()
  const go = () => {
    hapticLight()
    navigate(Pages.Advance)
  }
  return (
    <section className='home-section'>
      <Header title={tr('usdc.advanceTitle')} />
      <Row
        icon='dollar'
        title={t('contract.homeDollarsTitle')}
        line={t('contract.tileDollars')}
        right={
          open ? (
            <span className='feature-home__tag' data-testid='home-advance-active'>
              {t('contract.homeOpenTag', { count: open })}
            </span>
          ) : (
            <Chevron />
          )
        }
        onOpen={go}
        testId='home-action-advance'
      />
    </section>
  )
}
