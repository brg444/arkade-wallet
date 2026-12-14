import { SwapsContext } from '../../providers/swaps'
import SwapComingSoonSheet from '../../components/SwapComingSoonSheet'
import { hapticLight } from '../../lib/haptics'
import Glyph from '../../icons/Glyph'
import { useContext, useState } from 'react'
import AssetCard from '../../components/AssetCard'
import { usePortfolioFiat, type PortfolioRow } from '../../hooks/usePortfolioFiat'
import { ConfigContext } from '../../providers/config'
import { FiatContext } from '../../providers/fiat'
import { NavigationContext, Pages } from '../../providers/navigation'
import { prettyFiatAmount } from '../../lib/format'
import { FlowContext } from '../../providers/flow'
import { WalletContext } from '../../providers/wallet'
import { useTranslation } from '../../providers/language'
import { UsdcContext } from '../../providers/usdc'
import { USD_ACCOUNT_ID } from '../../lib/usdc/config'
import { Currencies } from '../../lib/types'
import { accountChartColorToken } from '../../lib/accountAssets'

/** The accounts Home lists, in its order (also what Receive and Send from
 * Home offer), alongside every portfolio row they were drawn from. */
export function useHomeAccountRows(): { accountRows: PortfolioRow[]; portfolioRows: PortfolioRow[] } {
  const { isVerifiedAsset } = useContext(WalletContext)
  const { rows } = usePortfolioFiat()
  // unverified assets are spoofable, so they never show on home at all —
  // they stay manageable in the Arkade Mint app
  const accountRows = rows.filter(
    (row) =>
      !row.mergedInto && (row.assetId === 'btc' || row.assetId === USD_ACCOUNT_ID || isVerifiedAsset(row.assetId)),
  )
  return { accountRows, portfolioRows: rows }
}

export default function AssetsSection() {
  const { swapAvailable } = useContext(SwapsContext)
  const [swapSheetOpen, setSwapSheetOpen] = useState(false)
  const { config } = useContext(ConfigContext)
  const { fiatDecimals } = useContext(FiatContext)
  const { setAssetInfo } = useContext(FlowContext)
  const { navigate } = useContext(NavigationContext)
  const { t } = useTranslation()
  const usdc = useContext(UsdcContext)
  const { accountRows } = useHomeAccountRows()

  const fiatLabel = (amount: number) => {
    const decimals = fiatDecimals()
    return prettyFiatAmount(amount, config.currency, {
      bitcoinUnit: config.unit,
      maximumFractionDigits: decimals,
      minimumFractionDigits: decimals,
    })
  }

  // How the total splits across accounts, for the bar a desktop window shows above them
  const total = accountRows.reduce((sum, row) => sum + (row.hasFiatPrice ? Math.max(0, row.fiatAmount) : 0), 0)
  const allocation =
    total > 0
      ? accountRows
          .filter((row) => row.hasFiatPrice && row.fiatAmount > 0)
          .map((row) => ({
            assetId: row.assetId,
            name: row.name,
            share: Math.round((row.fiatAmount / total) * 1000) / 10,
            color: accountChartColorToken(row.assetId === 'btc' ? 'BTC' : (row.fiatCurrency ?? row.ticker)),
          }))
      : []

  const handleAssetClick = (row: PortfolioRow) => {
    if (row.assetId === 'btc') {
      navigate(Pages.BitcoinDetail)
    } else if (row.assetId === USD_ACCOUNT_ID) {
      navigate(Pages.Usdc)
    } else if (row.fiatCurrency) {
      setAssetInfo({ assetId: row.assetId, supply: BigInt(0) })
      navigate(Pages.AccountDetail)
    } else {
      setAssetInfo({ assetId: row.assetId, supply: BigInt(0) })
      navigate(Pages.AppAssetDetail)
    }
  }

  const handleSwap = () => {
    hapticLight()
    if (swapAvailable || usdc.available) navigate(Pages.WalletSwap)
    else setSwapSheetOpen(true)
  }

  return (
    <section className='home-section home-section--ruled home-section--accounts'>
      <div className='home-section__header'>
        <h2 className='home-section-label'>{t('wallet.accounts')}</h2>
        <button
          type='button'
          onClick={handleSwap}
          data-testid='home-action-swap'
          className='home-section-action home-section-action--neutral'
        >
          <Glyph name='swap' size={17} strokeWidth={2} />
          {t('wallet.swap')}
        </button>
      </div>
      {/* the shares say what each account holds, so they hide with the balance */}
      {config.showBalance && allocation.length > 1 ? (
        <div
          className='home-allocation'
          role='img'
          aria-label={allocation.map((part) => `${part.name} ${part.share}%`).join(', ')}
          data-testid='home-allocation'
        >
          {allocation.map((part) => (
            <span key={part.assetId} style={{ flexGrow: part.share, background: `var(${part.color})` }} />
          ))}
        </div>
      ) : null}
      <div className='home-section__content'>
        {accountRows.map((row) => (
          <AssetCard
            key={row.assetId}
            assetId={row.assetId === 'btc' ? '' : row.assetId}
            name={row.name}
            ticker={row.ticker}
            icon={row.icon}
            decimals={row.decimals}
            balance={row.balance}
            fiatText={row.hasFiatPrice ? fiatLabel(row.fiatAmount) : undefined}
            trusted={row.assetId === USD_ACCOUNT_ID}
            hideBalanceLine={row.assetId === USD_ACCOUNT_ID && config.currency === Currencies.USD}
            onClick={() => handleAssetClick(row)}
          />
        ))}
      </div>
      <SwapComingSoonSheet isOpen={swapSheetOpen} onClose={() => setSwapSheetOpen(false)} />
    </section>
  )
}
