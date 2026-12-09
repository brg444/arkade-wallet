import { toXOnlySignerHex } from '@arkade-os/sdk'
import { useCallback, useContext, useEffect, useMemo, useState, type CSSProperties } from 'react'
import Button from '../../components/Button'
import {
  ContractList,
  ContractSheet,
  isEnded,
  openContractOnArrival,
  t,
  type ContractFeature,
  type ContractRowData,
} from '../../components/Contract'
import Glyph, { type GlyphName } from '../../icons/Glyph'
import { hapticLight } from '../../lib/haptics'
import { getPredictConfig } from '../../lib/predict/constants'
import { readPredictPositions, subscribePredictPositions } from '../../lib/predict/storage'
import { setEarnProtectTab } from '../../lib/sovereign/tab'
import {
  normalizeSovereignNetwork,
  readSovereignPositions,
  subscribeSovereignPositions,
} from '../../lib/sovereign/storage'
import { AspContext } from '../../providers/asp'
import { NavigationContext, Pages } from '../../providers/navigation'
import { UsdcContext } from '../../providers/usdc'
import { useTranslation } from '../../providers/language'
import { WalletContext } from '../../providers/wallet'
import { predictRow } from './Predict/rows'
import { isEarnPosition, sovereignRow } from './Sovereign/rows'
import { advanceRow } from './Usdc/Advance/rows'

type Feature = 'predict' | 'earn' | 'protect' | 'dollars'

const FEATURES: { id: Feature; icon: GlyphName; page: Pages; target: ContractFeature }[] = [
  { id: 'predict', icon: 'trendUp', page: Pages.Predict, target: 'predict' },
  { id: 'earn', icon: 'layers', page: Pages.Sovereign, target: 'sovereign' },
  { id: 'protect', icon: 'shield', page: Pages.Sovereign, target: 'sovereign' },
  { id: 'dollars', icon: 'dollar', page: Pages.Advance, target: 'dollars' },
]

type Translate = (key: string, params?: Record<string, string | number>) => string

/** The features' names stay translated with the wallet's navigation. */
const featureName = (tr: Translate, feature: Feature) =>
  feature === 'predict'
    ? tr('predict.title')
    : feature === 'earn'
      ? tr('sovereign.navEarn')
      : feature === 'protect'
        ? tr('sovereign.navProtect')
        : tr('usdc.advanceTitle')

type HomeRow = ContractRowData & { feature: Feature }

/** Every contract the wallet holds, across the four features, read from storage without opening any socket. */
export function useHomeContracts(enabled: Record<Feature, boolean>) {
  const { aspInfo } = useContext(AspContext)
  const { wallet } = useContext(WalletContext)
  const { collateralPositions = [] } = useContext(UsdcContext)
  const { navigate } = useContext(NavigationContext)
  const { t: tr } = useTranslation()
  const [predictTick, setPredictTick] = useState(0)
  const [sovereignTick, setSovereignTick] = useState(0)
  const [nowSec, setNowSec] = useState(() => Math.floor(Date.now() / 1000))
  const sovereignEnabled = enabled.earn || enabled.protect

  useEffect(() => {
    if (!enabled.predict) return
    return subscribePredictPositions(() => setPredictTick((n) => n + 1))
  }, [enabled.predict])

  useEffect(() => {
    if (!sovereignEnabled) return
    return subscribeSovereignPositions(() => setSovereignTick((n) => n + 1))
  }, [sovereignEnabled])

  const signer = useMemo(() => {
    try {
      return wallet.pubkey ? toXOnlySignerHex(wallet.pubkey).toLowerCase() : ''
    } catch {
      return ''
    }
  }, [wallet.pubkey])

  const predictPositions = useMemo(() => {
    if (!enabled.predict || !signer) return []
    const network = getPredictConfig(aspInfo.network, aspInfo.url || undefined).profile.id
    return readPredictPositions(network, signer)
    // predictTick re-reads storage when Predict writes its positions
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [aspInfo.network, aspInfo.url, enabled.predict, signer, predictTick])

  const sovereignPositions = useMemo(() => {
    if (!sovereignEnabled || !signer) return []
    return readSovereignPositions(normalizeSovereignNetwork(aspInfo.network), signer)
    // sovereignTick re-reads storage when Sovereign writes its positions
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [aspInfo.network, sovereignEnabled, signer, sovereignTick])

  const { rows, openCount, actionCount, nextCheckMs } = useMemo(() => {
    const out: HomeRow[] = []
    for (const pos of predictPositions) out.push({ ...predictRow(pos, nowSec), feature: 'predict' })
    for (const pos of sovereignPositions) {
      out.push({ ...sovereignRow(pos, nowSec), feature: isEarnPosition(pos) ? 'earn' : 'protect' })
    }
    if (enabled.dollars) {
      for (const pos of collateralPositions) out.push({ ...advanceRow(pos, nowSec), feature: 'dollars' })
    }
    const mapped = out.map((row) => ({
      ...row,
      id: `${row.feature}:${row.id}`,
      sub: `${featureName(tr, row.feature)} · ${row.sub}`,
    }))
    const live = mapped.filter((row) => !isEnded(row.status))
    let nextMs: number | null = null
    if (live.length > 0) {
      nextMs = 30_000
      for (const row of live) {
        if (row.endsAt && row.endsAt > nowSec) {
          nextMs = Math.min(nextMs, Math.max(1_000, (row.endsAt - nowSec) * 1_000))
        }
      }
    }
    return {
      rows: mapped,
      openCount: live.length,
      actionCount: live.filter((row) => row.status === 'action').length,
      nextCheckMs: nextMs,
    }
  }, [collateralPositions, enabled.dollars, nowSec, predictPositions, sovereignPositions, tr])

  useEffect(() => {
    if (nextCheckMs === null) return
    const timer = setTimeout(() => setNowSec(Math.floor(Date.now() / 1000)), nextCheckMs)
    return () => clearTimeout(timer)
  }, [nextCheckMs, nowSec])

  const open = useCallback(
    (id: string) => {
      const row = rows.find((r) => r.id === id)
      if (!row) return
      const feature = FEATURES.find((f) => f.id === row.feature)!
      if (row.feature === 'earn' || row.feature === 'protect') setEarnProtectTab(row.feature)
      openContractOnArrival(id.slice(id.indexOf(':') + 1), feature.target)
      navigate(feature.page)
    },
    [navigate, rows],
  )

  return useMemo(() => ({ rows, openCount, actionCount, open }), [actionCount, open, openCount, rows])
}

const date = (unixSec: number) =>
  new Date(unixSec * 1000).toLocaleDateString('en-US', { month: 'short', day: 'numeric' })

/** Phone Home: one row for every open contract, opening them all in a drawer. */
export function HomeContractsRow({ contracts }: { contracts: ReturnType<typeof useHomeContracts> }) {
  const [open, setOpen] = useState(false)
  const { rows, openCount, actionCount } = contracts
  if (!openCount) return null
  const next = rows
    .filter((row) => !isEnded(row.status) && row.endsAt)
    .reduce<number | null>((min, row) => (min === null || row.endsAt! < min ? row.endsAt! : min), null)
  return (
    <section className='cx-group' aria-labelledby='home-contracts-title'>
      <h2 id='home-contracts-title' className='cx-section cx-group__title'>
        {t('contract.yourContracts')}
      </h2>
      <button
        type='button'
        className='cx-row'
        aria-haspopup='dialog'
        data-testid='home-contracts-row'
        onClick={() => {
          hapticLight()
          setOpen(true)
        }}
      >
        <span className='cx-well'>
          <Glyph name='clock' size={20} strokeWidth={2} />
        </span>
        <span className='cx-row__text'>
          <strong className='cx-title cx-num'>
            {actionCount
              ? t('contract.homeOpenAction', { open: openCount, action: actionCount })
              : t('contract.homeOpen', { open: openCount })}
          </strong>
          {next ? <span className='cx-sub cx-num'>{t('contract.homeNext', { date: date(next) })}</span> : null}
        </span>
        {actionCount ? <span className='cx-tag cx-tag--act'>{t('contract.statusAction')}</span> : null}
      </button>
      <ContractSheet
        isOpen={open}
        onClose={() => setOpen(false)}
        title={t('contract.yourContracts')}
        foot={<Button label={t('contract.done')} secondary onClick={() => setOpen(false)} />}
      >
        <ContractList
          rows={rows}
          onSelect={(id) => {
            setOpen(false)
            contracts.open(id)
          }}
        />
      </ContractSheet>
    </section>
  )
}

const tileLine = (feature: Feature) =>
  feature === 'predict'
    ? t('contract.tilePredict')
    : feature === 'earn'
      ? t('contract.tileEarn')
      : feature === 'protect'
        ? t('contract.tileProtect')
        : t('contract.tileDollars')

/** Phone Home: the features in nav order. Two or fewer are full cards that share the width;
 *  three or four collapse into one compact row once the wallet holds funds. */
export function FeatureTiles({ enabled, compact }: { enabled: Record<Feature, boolean>; compact: boolean }) {
  const { navigate } = useContext(NavigationContext)
  const { t: tr } = useTranslation()
  const shown = FEATURES.filter((f) => enabled[f.id])
  if (!shown.length) return null
  const row = compact && shown.length > 2
  return (
    <section className='cx-group' aria-labelledby='home-tiles-title'>
      <h2 id='home-tiles-title' className='cx-section cx-group__title'>
        {t('contract.homeTiles')}
      </h2>
      <div
        className={row ? 'cx-tiles cx-tiles--compact' : 'cx-tiles'}
        style={{ '--tile-count': shown.length } as CSSProperties}
      >
        {shown.map((feature) => (
          <button
            key={feature.id}
            type='button'
            className='cx-tile'
            data-testid={`home-tile-${feature.id}`}
            onClick={() => {
              hapticLight()
              if (feature.id === 'earn' || feature.id === 'protect') setEarnProtectTab(feature.id)
              navigate(feature.page)
            }}
          >
            <span className='cx-well'>
              <Glyph name={feature.icon} size={20} strokeWidth={2} />
            </span>
            <span className='cx-tile__text'>
              <strong className='cx-title'>{featureName(tr, feature.id)}</strong>
              {row ? null : <span className='cx-sub'>{tileLine(feature.id)}</span>}
            </span>
          </button>
        ))}
      </div>
    </section>
  )
}
