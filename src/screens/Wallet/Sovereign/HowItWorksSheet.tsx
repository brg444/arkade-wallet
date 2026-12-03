import Button from '../../../components/Button'
import SheetModal from '../../../components/SheetModal'
import Glyph from '../../../icons/Glyph'
import { useTranslation } from '../../../providers/language'

interface HowItWorksSheetProps {
  isOpen: boolean
  onClose: () => void
}

export default function HowItWorksSheet({ isOpen, onClose }: HowItWorksSheetProps) {
  const { t } = useTranslation()

  const items = [
    { icon: 'lock' as const, title: t('sovereign.howNoCustodyTitle'), body: t('sovereign.howNoCustodyBody') },
    { icon: 'check' as const, title: t('sovereign.howFixedTitle'), body: t('sovereign.howFixedBody') },
    { icon: 'shield' as const, title: t('sovereign.howNoLiqTitle'), body: t('sovereign.howNoLiqBody') },
    { icon: 'clock' as const, title: t('sovereign.howSettleTitle'), body: t('sovereign.howSettleBody') },
  ]

  return (
    <SheetModal isOpen={isOpen} onClose={onClose} labelledBy='sovereign-how-title'>
      <div className='sovereign-sheet'>
        <h2 id='sovereign-how-title' className='sovereign-sheet__title'>
          {t('sovereign.howTitle')}
        </h2>
        <div className='sovereign-how-list'>
          {items.map((item) => (
            <div key={item.title} className='sovereign-how-item'>
              <span className='predict-well predict-well--tint'>
                <Glyph name={item.icon} size={18} strokeWidth={2} />
              </span>
              <div className='min-w-0 flex-1'>
                <p className='sovereign-how-item__title'>{item.title}</p>
                <p className='sovereign-note'>{item.body}</p>
              </div>
            </div>
          ))}
        </div>
        <p className='sovereign-privacy-note'>{t('sovereign.howPrivacyNote')}</p>
        <div className='mt-4'>
          <Button label={t('common.gotIt')} onClick={onClose} />
        </div>
      </div>
    </SheetModal>
  )
}
