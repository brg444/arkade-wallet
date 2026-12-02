import { ReactNode, createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react'
import { WalletContext } from './wallet'
import { noUserDefinedPassword } from '../lib/privateKey'
import { minSatsToNudge } from '../lib/constants'
import { NavigationContext, Pages } from './navigation'
import { OptionsContext } from './options'
import { SettingsOptions } from '../lib/types'
import DismissibleBanner from '../components/DismissibleBanner'
import Glyph from '../icons/Glyph'
import { useTranslation } from './language'

type NudgeContextProps = {
  nudge: ReactNode
  nudgeVisible: boolean
  nudgeCheckComplete: boolean
}

export const NudgeContext = createContext<NudgeContextProps>({
  nudge: null,
  nudgeVisible: false,
  nudgeCheckComplete: false,
})

export const NudgeProvider = ({ children }: { children: ReactNode }) => {
  const { t } = useTranslation()
  const { balance, wallet } = useContext(WalletContext)
  const { setOption } = useContext(OptionsContext)
  const { navigate } = useContext(NavigationContext)

  const [dismissed, setDismissed] = useState(false)
  const [shouldShow, setShouldShow] = useState(false)
  const [checkComplete, setCheckComplete] = useState(false)

  const navigateToSettings = useCallback(() => {
    setOption(SettingsOptions.Password)
    navigate(Pages.Settings)
    setDismissed(true)
  }, [setOption, navigate])

  const dismissNudge = useCallback(() => {
    setDismissed(true)
  }, [])

  useEffect(() => {
    if (!wallet || wallet.passkeyPrf || !balance || dismissed) {
      setShouldShow(false)
      setCheckComplete(true)
      return
    }
    let cancelled = false
    setCheckComplete(false)
    noUserDefinedPassword()
      .then((noPassword) => {
        if (!cancelled) {
          setShouldShow(noPassword && balance > minSatsToNudge)
        }
      })
      .catch(() => {
        if (!cancelled) setShouldShow(false)
      })
      .finally(() => {
        if (!cancelled) setCheckComplete(true)
      })
    return () => {
      cancelled = true
    }
  }, [wallet, balance, dismissed])

  const nudgeVisible = Boolean(shouldShow && !dismissed)

  const nudge = useMemo(
    () => (
      <DismissibleBanner
        id='password-nudge'
        icon={<Glyph name='lock' size={18} />}
        title={t('components.protectWalletWithPassword')}
        action={{ label: t('settings.setPassword'), onClick: navigateToSettings }}
        onDismiss={dismissNudge}
        visible={nudgeVisible}
      />
    ),
    [t, navigateToSettings, dismissNudge, nudgeVisible],
  )

  const value = useMemo(
    () => ({ nudge, nudgeVisible, nudgeCheckComplete: checkComplete }),
    [nudge, nudgeVisible, checkComplete],
  )

  return <NudgeContext.Provider value={value}>{children}</NudgeContext.Provider>
}
