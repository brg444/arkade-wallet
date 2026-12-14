import { useContext } from 'react'
import TransactionsList, { shouldHideDevAssetTx } from '../../components/TransactionsList'
import Glyph from '../../icons/Glyph'
import { hapticLight } from '../../lib/haptics'
import { useTranslation } from '../../providers/language'
import { NavigationContext, Pages } from '../../providers/navigation'
import { WalletContext } from '../../providers/wallet'

/**
 * Phone Home: the latest activity row, with a way into the full list.
 * Renders nothing until there is activity to show; on short screens the
 * stylesheet drops it so Home keeps fitting without scrolling.
 */
export default function HomeRecent() {
  const { assetMetadataCache, txs } = useContext(WalletContext)
  const { navigate } = useContext(NavigationContext)
  const { t } = useTranslation()
  const hasActivity = txs.some((tx) => !shouldHideDevAssetTx(tx, assetMetadataCache))
  if (!hasActivity) return null

  const viewAll = () => {
    hapticLight()
    navigate(Pages.Activity)
  }
  return (
    <section className='home-section home-recent' aria-labelledby='home-recent-title'>
      <div className='home-section__header'>
        <h2 className='home-section-label' id='home-recent-title'>
          {t('wallet.recentActivity')}
        </h2>
        <button
          type='button'
          className='home-section-action home-section-action--quiet'
          onClick={viewAll}
          data-testid='home-recent-view-all'
        >
          {t('wallet.viewAll')}
          <Glyph name='chevronRight' size={16} strokeWidth={2} />
        </button>
      </div>
      <div className='home-recent__card'>
        <TransactionsList mode='static' limit={1} />
      </div>
    </section>
  )
}
