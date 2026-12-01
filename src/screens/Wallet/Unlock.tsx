import { useContext, useState } from 'react'
import { PasskeyCancelled } from '@arkade-os/sdk'
import { WalletContext } from '../../providers/wallet'
import { consoleError } from '../../lib/logs'
import NeedsPassword from '../../components/NeedsPassword'
import Header from '../../components/Header'
import { useTranslation } from '../../providers/language'

export default function Unlock() {
  const { unlockWallet, unlockWithPasskey, unlockFailure } = useContext(WalletContext)
  const { t } = useTranslation()

  // A password that was accepted, followed by a wallet that failed to start, comes back to a new
  // Unlock screen: the one that submitted it gave way to Home in between.
  const [error, setError] = useState(() => (unlockFailure === 'connection' ? t('unlock.connectionFailed') : ''))
  const [unlocking, setUnlocking] = useState(false)

  const handleUnlock = async (password: string) => {
    setError('')
    setUnlocking(true)
    try {
      // App sends the wallet home once the password is accepted; nothing to navigate to here.
      await unlockWallet(password)
    } catch (err) {
      setUnlocking(false)
      if (err instanceof Error && err.message === 'Invalid password') {
        return setError(t('unlock.invalidPassword'))
      }
      consoleError(err, 'error unlocking wallet')
      setError(t('unlock.connectionFailed'))
    }
  }

  const handlePasskey = async () => {
    setError('')
    setUnlocking(true)
    try {
      // App sends the wallet home once the passkey is accepted; nothing to navigate to here.
      await unlockWithPasskey()
    } catch (err) {
      setUnlocking(false)
      if (err instanceof PasskeyCancelled) return
      consoleError(err, 'error unlocking wallet with passkey')
      setError(t('unlock.passkeyFailed'))
    }
  }

  // While unlocking, render nothing — the boot animation from App.tsx
  // covers this loading state visually.
  if (unlocking) return null

  return (
    <>
      <Header text={t('unlock.title')} />
      <NeedsPassword error={error} onPassword={handleUnlock} onPasskey={handlePasskey} />
    </>
  )
}
