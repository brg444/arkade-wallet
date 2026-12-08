import type { ReactNode } from 'react'
import { useTranslation } from '../providers/language'

/**
 * Setting up, unlocking or waiting on the server, on a desktop window: the brand on one side and
 * the flow in a column of its own on the other, both fitting the window.
 */
export default function DesktopOnboard({ children }: { children: ReactNode }) {
  const { t } = useTranslation()

  return (
    <div className='desktop-onboard' data-testid='desktop-onboard'>
      <aside className='desktop-onboard__brand' aria-hidden='true'>
        <span className='desktop-onboard__mark'>Arkade</span>
        <div className='desktop-onboard__pitch'>
          <p className='desktop-onboard__title'>{t('init.desktopTitle')}</p>
          <p className='desktop-onboard__sub'>{t('init.desktopSub')}</p>
        </div>
      </aside>
      <div className='desktop-onboard__flow'>
        <div className='desktop-onboard__column'>{children}</div>
      </div>
    </div>
  )
}
