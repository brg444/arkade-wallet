import { useContext } from 'react'
import Glyph from '../../icons/Glyph'
import { hapticLight } from '../../lib/haptics'
import { collateralAdvanceAvailable, normalizeSovereignNetwork } from '../../lib/usdc/config'
import { AspContext } from '../../providers/asp'
import { useTranslation } from '../../providers/language'
import { NavigationContext, Pages } from '../../providers/navigation'
import { UsdcContext } from '../../providers/usdc'

/** Home's entry card into Collateral Advances (Bitcoin-backed USD on mainnet or Mutinynet). */
export default function AdvanceSection() {
  const { aspInfo } = useContext(AspContext)
  const { collateralPositions = [] } = useContext(UsdcContext)
  const { navigate } = useContext(NavigationContext)
  const { t } = useTranslation()

  const network = normalizeSovereignNetwork(aspInfo.network)
  const visible = collateralAdvanceAvailable(undefined, network) || collateralPositions.length > 0
  if (!visible) return null

  const activeCount = collateralPositions.filter((pos) => pos.status !== 'cancelled' && pos.status !== 'closed').length

  const open = () => {
    hapticLight()
    navigate(Pages.Advance)
  }

  return (
    <section className='home-section'>
      <div className='home-section__header'>
        <button type='button' className='predict-home__heading' onClick={open}>
          <h2 className='home-section-label'>{t('usdc.advanceTitle')}</h2>
          <Glyph name='chevronRight' size={18} strokeWidth={2} />
        </button>
      </div>
      <button type='button' className='predict-home focusable' onClick={open} data-testid='home-action-advance'>
        <span className='predict-well predict-well--tint' aria-hidden='true'>
          <Glyph name='lock' size={20} strokeWidth={2} />
        </span>
        <span className='flex min-w-0 flex-1 flex-col gap-0.5 text-left'>
          <span className='predict-home__title'>{t('usdc.advanceAction')}</span>
          <span className='predict-note'>{t('usdc.advanceSubtitle')}</span>
        </span>
        {activeCount > 0 ? (
          <span className='predict-tag predict-tag--won' data-testid='home-advance-active'>
            {`${activeCount} open`}
          </span>
        ) : (
          <Glyph name='chevronRight' size={18} strokeWidth={2} />
        )}
      </button>
    </section>
  )
}
