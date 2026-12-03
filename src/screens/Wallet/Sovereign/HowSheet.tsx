import Button from '../../../components/Button'
import SheetModal from '../../../components/SheetModal'
import Glyph from '../../../icons/Glyph'
import { hapticLight } from '../../../lib/haptics'
import { useOptionsTranslation } from './english'

/** What an option here is, in four short lines, with the same steps Predict uses for its own. */
export default function HowSheet({ isOpen, onClose }: { isOpen: boolean; onClose: () => void }) {
  const { t } = useOptionsTranslation()
  const steps = [
    { icon: 'lock' as const, title: t('sovereign.howVaultTitle'), body: t('sovereign.howVault') },
    { icon: 'check' as const, title: t('sovereign.howFixedTitle'), body: t('sovereign.howFixed') },
    { icon: 'shield' as const, title: t('sovereign.howNoCallsTitle'), body: t('sovereign.howNoCalls') },
    { icon: 'clock' as const, title: t('sovereign.howSettleTitle'), body: t('sovereign.howSettle') },
  ]
  return (
    <SheetModal isOpen={isOpen} onClose={onClose} labelledBy='sovereign-how-title'>
      <div className='sovereign-sheet' data-testid='sovereign-how'>
        <h2 id='sovereign-how-title' className='predict-sheet-title'>
          {t('sovereign.howTitle')}
        </h2>
        <p className='predict-intro__body'>{t('sovereign.howBody')}</p>
        <div className='mt-2'>
          {steps.map((step) => (
            <div key={step.title} className='predict-step'>
              <span className='predict-well predict-well--tint'>
                <Glyph name={step.icon} size={20} strokeWidth={2} />
              </span>
              <span className='flex flex-col gap-0.5'>
                <span className='predict-step__title'>{step.title}</span>
                <span className='predict-note'>{step.body}</span>
              </span>
            </div>
          ))}
        </div>
        <div className='mt-4'>
          <Button
            label={t('sovereign.gotIt')}
            onClick={() => {
              hapticLight()
              onClose()
            }}
          />
        </div>
      </div>
    </SheetModal>
  )
}
