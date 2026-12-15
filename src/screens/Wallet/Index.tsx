import { useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import DismissibleBanner from '../../components/DismissibleBanner'
import ErrorMessage from '../../components/Error'
import { WalletContext } from '../../providers/wallet'
import { OperatorContext } from '../../providers/operator'
import { operatorErrorText } from '../../lib/operator'
import { ConfigContext } from '../../providers/config'
import HomeIcon from '../../icons/Home'
import Padded from '../../components/Padded'
import Content from '../../components/Content'
import FlexCol from '../../components/FlexCol'
import { NavigationContext } from '../../providers/navigation'
import { NudgeContext } from '../../providers/nudge'
import { AnnouncementContext } from '../../providers/announcements'
import { WalletStaggerContainer, WalletStaggerChild } from '../../components/WalletLoadIn'
import { pwaCanInstall, usePwaInstalled, canPromptInstall, promptPwaInstall } from '../../lib/pwa'
import { isIOS, isAndroid } from '../../lib/browser'
import { getBootAnimActive, subscribeBootAnim } from '../../lib/bootCover'
import { getPredictConfig } from '../../lib/predict/constants'
import { isSovereignEnabled } from '../../lib/sovereign/storage'
import { nclAvailable, normalizeSovereignNetwork } from '../../lib/borrow/config'
import { UsdcContext } from '../../providers/usdc'
import HomeHeader from './HomeHeader'
import PortfolioHero from './PortfolioHero'
import HomeQuickActions from './HomeQuickActions'
import AssetsSection, { useHomeAccountRows } from './AssetsSection'
import AccountPickerSheet, { type AccountAction, useAccountAction } from './AccountPickerSheet'
import { hasSpendable } from './accountSend'
import BalanceChart from './BalanceChart'
import { useIsDesktop } from '../../hooks/useIsDesktop'
import { usePortfolioBalanceDisplay } from '../../hooks/usePortfolioBalanceDisplay'
import { usePortfolioFiat } from '../../hooks/usePortfolioFiat'
import { ContractDesk, ContractList, paneButton, useContractPane } from '../../components/Contract'
import { useHomeContracts } from './HomeContracts'
import { DollarsHome, EarnProtectHome, openCount, PredictHome } from './HomeFeatures'
import ContactsSection from './ContactsSection'
import { readContacts } from '../../lib/contacts'
import { useReducedMotion } from '../../hooks/useReducedMotion'
import { BackupContext } from '@/providers/backup'
import { useTranslation } from '../../providers/language'

export default function Wallet() {
  const { revalidatingOperator, operatorRevalidationFailed } = useContext(WalletContext)
  const { operatorInfo } = useContext(OperatorContext)
  const { announcement } = useContext(AnnouncementContext)
  const { config } = useContext(ConfigContext)
  const { backupAndUpdateConfig } = useContext(BackupContext)
  const { isInitialLoad } = useContext(NavigationContext)
  const { nudge, nudgeCheckComplete } = useContext(NudgeContext)
  const { nclPositions = [] } = useContext(UsdcContext)
  const { t } = useTranslation()
  const predictEnabled = getPredictConfig(operatorInfo.network, operatorInfo.url || undefined).enabled
  const desktop = useIsDesktop()
  const sovereignEnabled = isSovereignEnabled(operatorInfo.network)
  const advanceEnabled = nclAvailable(normalizeSovereignNetwork(operatorInfo.network)) || nclPositions.length > 0
  const operatorUnavailable = operatorInfo.unreachable || Boolean(revalidatingOperator)
  const operatorStatusBanner =
    operatorInfo.unreachable || Boolean(operatorRevalidationFailed) ? (
      <div role='status'>
        <ErrorMessage
          error
          text={
            operatorInfo.unreachable
              ? operatorErrorText(operatorInfo, t('wallet.showingLastSyncedData'), t('errors.outdatedWallet'))
              : t('wallet.operatorSignerUnverified')
          }
        />
      </div>
    ) : null
  const enabled = useMemo(
    () => ({ predict: predictEnabled, earn: sovereignEnabled, protect: sovereignEnabled, dollars: advanceEnabled }),
    [predictEnabled, sovereignEnabled, advanceEnabled],
  )
  const contracts = useHomeContracts(enabled)
  const pane = useContractPane()
  const { totalSats, totalFiat } = usePortfolioFiat()
  const funded = totalSats > 0 || totalFiat > 0
  const contacts = useMemo(readContacts, [])

  const [homeScrolled, setHomeScrolled] = useState(false)
  const [balanceCollapseProgress, setBalanceCollapseProgress] = useState(0)
  const bootAnimActive = useSyncExternalStore(subscribeBootAnim, getBootAnimActive)
  const {
    balance: portfolioBalance,
    maskedBalance: maskedPortfolioBalance,
    unit: portfolioBalanceUnit,
  } = usePortfolioBalanceDisplay()
  const prefersReducedMotion = useReducedMotion()
  // Capture isInitialLoad at mount — it goes false before boot animation ends,
  // which would switch the stagger container from motion.div to plain div
  const shouldStagger = useRef(isInitialLoad).current

  const balanceRef = useRef<HTMLDivElement | null>(null)

  const pwaInstalled = usePwaInstalled()
  const dismissed = (config?.dismissedBanners ?? []).includes('pwa-install')
  const showPwaBanner = pwaCanInstall() && (isIOS() || isAndroid()) && !pwaInstalled && !dismissed
  const pwaBannerVisible = Boolean(nudgeCheckComplete && showPwaBanner)
  const hasHomeNotices = Boolean(nudge || pwaBannerVisible)

  const pwaDescription = isIOS() ? t('wallet.installIosDescription') : t('wallet.installAndroidDescription')

  const dismissPwaBanner = () => {
    if (!config) return
    const dismissedBanners = [...(config.dismissedBanners ?? []), 'pwa-install']
    backupAndUpdateConfig({ ...config, dismissedBanners })
  }

  useEffect(() => {
    const scrollEl = document.querySelector<HTMLElement>('.wallet-home-content')
    if (!scrollEl) return

    let frame = 0
    const updateScrolled = () => {
      frame = 0
      setHomeScrolled(scrollEl.scrollTop > 2)

      const balanceEl = balanceRef.current
      if (!balanceEl) {
        setBalanceCollapseProgress(0)
        return
      }

      // Measure relative to the scroller so cover scale transforms don't skew it.
      const origin = scrollEl.getBoundingClientRect().top
      const balanceTop = balanceEl.getBoundingClientRect().top - origin
      const headerBottom = (document.querySelector('.home-header')?.getBoundingClientRect().bottom ?? 56) - origin
      const collapseStart = headerBottom + 12
      const collapseEnd = headerBottom - 28
      const progress = prefersReducedMotion
        ? Number(balanceTop <= headerBottom)
        : (collapseStart - balanceTop) / (collapseStart - collapseEnd)
      setBalanceCollapseProgress(Math.max(0, Math.min(1, progress)))
    }

    const handleScroll = () => {
      if (frame) return
      frame = window.requestAnimationFrame(updateScrolled)
    }

    updateScrolled()
    scrollEl.addEventListener('scroll', handleScroll, { passive: true })
    return () => {
      if (frame) window.cancelAnimationFrame(frame)
      scrollEl.removeEventListener('scroll', handleScroll)
    }
  }, [prefersReducedMotion])

  // Receive and Send ask which account first, once there is a choice to make:
  // any account can receive, only one holding something can send
  const { accountRows, portfolioRows } = useHomeAccountRows()
  const sendableRows = accountRows.filter(hasSpendable)
  const [picking, setPicking] = useState<AccountAction>()
  const openAccount = useAccountAction()
  const bitcoinRow = accountRows.find((row) => row.assetId === 'btc') ?? accountRows[0]
  const handleReceive = () => {
    if (accountRows.length > 1) return setPicking('receive')
    if (bitcoinRow) openAccount('receive', bitcoinRow, portfolioRows)
  }
  const handleSend = () => {
    if (sendableRows.length > 1) return setPicking('send')
    // one account to send from opens it; none still opens Send to scan or paste
    const only = sendableRows[0] ?? bitcoinRow
    if (only) openAccount('send', only, portfolioRows)
  }

  const notices = (
    <>
      {hasHomeNotices ? (
        <WalletStaggerChild animate={shouldStagger} className='home-stack__notices'>
          <FlexCol gap='0.75rem'>
            {nudge}
            <DismissibleBanner
              id='pwa-install'
              icon={<HomeIcon />}
              title={t('wallet.addArkadeToHome')}
              description={pwaDescription}
              action={
                canPromptInstall()
                  ? {
                      label: t('wallet.install'),
                      onClick: async () => {
                        const outcome = await promptPwaInstall().catch(() => null)
                        if (outcome) dismissPwaBanner()
                      },
                    }
                  : undefined
              }
              onDismiss={dismissPwaBanner}
              visible={pwaBannerVisible}
            />
          </FlexCol>
        </WalletStaggerChild>
      ) : null}
    </>
  )

  const picker = (
    <AccountPickerSheet
      action={picking}
      rows={picking === 'send' ? sendableRows : accountRows}
      portfolioRows={portfolioRows}
      onClose={() => setPicking(undefined)}
    />
  )

  const deposit = funded ? null : (
    <p className='cx-note' data-testid='home-deposit-note'>
      {t('wallet.depositToStart')}
    </p>
  )

  // A desktop window: what you hold in the main column; once a contract exists, every open
  // contract in a pane on the right, which hides completely. The nav carries the features.
  if (desktop) {
    const showPane = pane.open && contracts.rows.length > 0
    const paneAux = contracts.rows.length > 0 && !pane.open ? paneButton(contracts.rows, pane.toggle) : null
    return (
      <Content className='wallet-home-content wallet-home-content--desktop'>
        <Padded>
          {announcement}
          <HomeHeader
            aux={
              paneAux ? (
                <button
                  type='button'
                  className='icon-button'
                  aria-label={paneAux.auxAriaLabel}
                  aria-expanded={paneAux.auxExpanded}
                  onClick={paneAux.auxFunc}
                  data-testid='contract-pane-toggle'
                >
                  {paneAux.auxIcon}
                </button>
              ) : null
            }
            balance={portfolioBalance}
            balanceUnit={portfolioBalanceUnit}
            maskedBalance={maskedPortfolioBalance}
          />
          <ContractDesk
            paneOpen={showPane}
            onHidePane={pane.toggle}
            pane={<ContractList rows={contracts.rows} onSelect={contracts.open} />}
          >
            <WalletStaggerContainer animate={shouldStagger} className='home-desk' hold={bootAnimActive}>
              <WalletStaggerChild animate={shouldStagger} className='home-stack__hero'>
                <PortfolioHero ref={balanceRef} />
                {deposit}
                {operatorStatusBanner}
              </WalletStaggerChild>
              <WalletStaggerChild animate={shouldStagger} className='home-stack__actions'>
                <HomeQuickActions
                  onReceive={handleReceive}
                  onSend={handleSend}
                  receiveDisabled={operatorUnavailable}
                  sendDisabled={operatorUnavailable}
                />
              </WalletStaggerChild>
              {notices}
              <WalletStaggerChild animate={shouldStagger} className='home-desk__chart'>
                <BalanceChart priced={predictEnabled || sovereignEnabled} />
              </WalletStaggerChild>
              <WalletStaggerChild animate={shouldStagger} className='home-stack__section'>
                <AssetsSection />
              </WalletStaggerChild>
            </WalletStaggerContainer>
          </ContractDesk>
        </Padded>
        {picker}
      </Content>
    )
  }

  return (
    <Content className={homeScrolled ? 'wallet-home-content wallet-home-content--scrolled' : 'wallet-home-content'}>
      <Padded>
        {announcement}
        <HomeHeader
          balance={portfolioBalance}
          balanceProgress={balanceCollapseProgress}
          balanceUnit={portfolioBalanceUnit}
          maskedBalance={maskedPortfolioBalance}
        />
        <WalletStaggerContainer animate={shouldStagger} className='home-stack' hold={bootAnimActive}>
          <WalletStaggerChild animate={shouldStagger} className='home-stack__hero'>
            <PortfolioHero ref={balanceRef} collapseProgress={balanceCollapseProgress} />
            {deposit}
            {operatorStatusBanner}
          </WalletStaggerChild>
          <WalletStaggerChild animate={shouldStagger} className='home-stack__actions'>
            <HomeQuickActions
              onReceive={handleReceive}
              onSend={handleSend}
              receiveDisabled={operatorUnavailable}
              sendDisabled={operatorUnavailable}
            />
          </WalletStaggerChild>
          {notices}
          {contacts.length ? (
            <WalletStaggerChild animate={shouldStagger} className='home-stack__section'>
              <ContactsSection contacts={contacts} />
            </WalletStaggerChild>
          ) : null}
          <WalletStaggerChild animate={shouldStagger} className='home-stack__section'>
            <AssetsSection />
          </WalletStaggerChild>
          {enabled.predict ? (
            <WalletStaggerChild animate={shouldStagger} className='home-stack__section'>
              <PredictHome open={openCount(contracts, 'predict')} />
            </WalletStaggerChild>
          ) : null}
          {enabled.earn || enabled.protect ? (
            <WalletStaggerChild animate={shouldStagger} className='home-stack__section'>
              <EarnProtectHome
                earn={enabled.earn}
                protect={enabled.protect}
                openEarn={openCount(contracts, 'earn')}
                openProtect={openCount(contracts, 'protect')}
              />
            </WalletStaggerChild>
          ) : null}
          {enabled.dollars ? (
            <WalletStaggerChild animate={shouldStagger} className='home-stack__section'>
              <DollarsHome open={openCount(contracts, 'dollars')} />
            </WalletStaggerChild>
          ) : null}
        </WalletStaggerContainer>
      </Padded>
      {picker}
    </Content>
  )
}
