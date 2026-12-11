import { toXOnlySignerHex } from '@arkade-os/sdk'
import { useCallback, useContext, useEffect, useMemo, useState } from 'react'
import { isEnded, openContractOnArrival, type ContractFeature, type ContractRowData } from '../../components/Contract'
import type { GlyphName } from '../../icons/Glyph'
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
import { loanRow } from './Usdc/Borrow/model'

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
  const { collateralPositions = [], nclPositions = [] } = useContext(UsdcContext)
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
      for (const pos of nclPositions) out.push({ ...loanRow(pos, nowSec), feature: 'dollars' })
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
  }, [collateralPositions, enabled.dollars, nclPositions, nowSec, predictPositions, sovereignPositions, tr])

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
