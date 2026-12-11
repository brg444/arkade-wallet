import { useContext } from 'react'
import { useTranslation } from '../providers/language'
import HomeIcon from '../icons/Home'
import HistoryIcon from '../icons/History'
import SettingsIcon from '../icons/Settings'
import Glyph from '../icons/Glyph'
import { hapticLight } from '../lib/haptics'
import { SettingsOptions } from '../lib/types'
import { NavigationContext, Pages } from '../providers/navigation'
import { OptionsContext } from '../providers/options'
import { AspContext } from '../providers/asp'
import { getPredictConfig } from '../lib/predict/constants'
import { isSovereignEnabled } from '../lib/sovereign/storage'
import { setEarnProtectTab, useEarnProtectTab, type EarnProtectTab } from '../lib/sovereign/tab'
import { nclAvailable, normalizeSovereignNetwork } from '../lib/usdc/config'
import { UsdcContext } from '../providers/usdc'
import UsersRound from '../icons/UsersRound'

interface DesktopWalletShellProps {
  logoVisible: boolean
  page: Pages
}

export default function DesktopWalletShell({ logoVisible, page }: DesktopWalletShellProps) {
  const { aspInfo } = useContext(AspContext)
  const { navigate } = useContext(NavigationContext)
  const { setOption, option } = useContext(OptionsContext)
  const { collateralPositions = [], nclPositions = [] } = useContext(UsdcContext)

  const { t } = useTranslation()

  const predictEnabled = getPredictConfig(aspInfo.network, aspInfo.url || undefined).enabled
  const sovereignEnabled = isSovereignEnabled(aspInfo.network)
  const advanceEnabled =
    nclAvailable(normalizeSovereignNetwork(aspInfo.network)) ||
    collateralPositions.length > 0 ||
    nclPositions.length > 0
  const predictActive = page === Pages.Predict
  const sovereignActive = page === Pages.Sovereign
  const advanceActive = page === Pages.Advance
  const earnProtectTab = useEarnProtectTab()
  const activityActive = page === Pages.Activity || page === Pages.Transaction
  const contactsPage = page === Pages.Settings && option === SettingsOptions.Contacts
  const settingsActive = (page === Pages.Settings && !contactsPage) || page === Pages.Vtxos
  const homeActive =
    !predictActive && !sovereignActive && !advanceActive && !activityActive && !settingsActive && !contactsPage

  const goHome = () => {
    hapticLight()
    navigate(Pages.Wallet)
  }

  const goToPredict = () => {
    hapticLight()
    navigate(Pages.Predict)
  }

  const goToEarnProtect = (tab: EarnProtectTab) => {
    hapticLight()
    setEarnProtectTab(tab)
    navigate(Pages.Sovereign)
  }

  const goToAdvance = () => {
    hapticLight()
    navigate(Pages.Advance)
  }

  const goToActivity = () => {
    hapticLight()
    navigate(Pages.Activity)
  }

  const goToSettings = () => {
    hapticLight()
    setOption(SettingsOptions.Menu)
    navigate(Pages.Settings)
  }

  const contactsActive = contactsPage

  return (
    <aside className='desktop-wallet-shell' aria-label='Wallet navigation'>
      <div className='desktop-wallet-brand' style={{ visibility: logoVisible ? 'visible' : 'hidden' }}>
        <span>Arkade</span>
      </div>
      <nav className='desktop-wallet-nav' aria-label='Primary navigation'>
        <button
          type='button'
          className={
            homeActive ? 'desktop-wallet-nav__item desktop-wallet-nav__item--active' : 'desktop-wallet-nav__item'
          }
          aria-current={homeActive ? 'page' : undefined}
          data-testid='desktop-nav-home'
          onClick={goHome}
        >
          <HomeIcon size={20} strokeWidth={1.8} />
          <span>{t('common.home')}</span>
        </button>
        {predictEnabled ? (
          <button
            type='button'
            className={
              predictActive ? 'desktop-wallet-nav__item desktop-wallet-nav__item--active' : 'desktop-wallet-nav__item'
            }
            aria-current={predictActive ? 'page' : undefined}
            data-testid='desktop-nav-predict'
            onClick={goToPredict}
          >
            <Glyph name='predict' size={20} strokeWidth={1.8} />
            <span>{t('predict.title')}</span>
          </button>
        ) : null}
        {sovereignEnabled
          ? (['earn', 'protect'] as const).map((tab) => {
              const active = sovereignActive && earnProtectTab === tab
              return (
                <button
                  key={tab}
                  type='button'
                  className={
                    active ? 'desktop-wallet-nav__item desktop-wallet-nav__item--active' : 'desktop-wallet-nav__item'
                  }
                  aria-current={active ? 'page' : undefined}
                  data-testid={`desktop-nav-${tab}`}
                  onClick={() => goToEarnProtect(tab)}
                >
                  <Glyph name={tab === 'earn' ? 'layers' : 'shield'} size={20} strokeWidth={1.8} />
                  <span>{tab === 'earn' ? t('sovereign.navEarn') : t('sovereign.navProtect')}</span>
                </button>
              )
            })
          : null}
        {advanceEnabled ? (
          <button
            type='button'
            className={
              advanceActive ? 'desktop-wallet-nav__item desktop-wallet-nav__item--active' : 'desktop-wallet-nav__item'
            }
            aria-current={advanceActive ? 'page' : undefined}
            data-testid='desktop-nav-advance'
            onClick={goToAdvance}
          >
            <Glyph name='lock' size={20} strokeWidth={1.8} />
            <span>{t('usdc.advanceTitle')}</span>
          </button>
        ) : null}
        <button
          type='button'
          className={
            activityActive ? 'desktop-wallet-nav__item desktop-wallet-nav__item--active' : 'desktop-wallet-nav__item'
          }
          aria-current={activityActive ? 'page' : undefined}
          data-testid='desktop-nav-activity'
          onClick={goToActivity}
        >
          <HistoryIcon size={20} strokeWidth={1.8} />
          <span>{t('wallet.activity')}</span>
        </button>
        <button
          type='button'
          className={
            contactsActive ? 'desktop-wallet-nav__item desktop-wallet-nav__item--active' : 'desktop-wallet-nav__item'
          }
          aria-current={contactsActive ? 'page' : undefined}
          data-testid='desktop-nav-contacts'
          onClick={() => {
            hapticLight()
            setOption(SettingsOptions.Contacts)
            navigate(Pages.Settings)
          }}
        >
          <UsersRound />
          <span>{t('contacts.title')}</span>
        </button>
        <button
          type='button'
          className={
            settingsActive && !contactsActive
              ? 'desktop-wallet-nav__item desktop-wallet-nav__item--active'
              : 'desktop-wallet-nav__item'
          }
          aria-current={settingsActive && !contactsActive ? 'page' : undefined}
          data-testid='desktop-nav-settings'
          onClick={goToSettings}
        >
          <SettingsIcon size={19} strokeWidth={1.8} />
          <span>{t('settings.title')}</span>
        </button>
      </nav>
    </aside>
  )
}
