import { useContext, useEffect, useState } from 'react'
import Button from '../../../components/Button'
import ButtonsOnBottom from '../../../components/ButtonsOnBottom'
import Padded from '../../../components/Padded'
import Header from '../../../components/Header'
import Content from '../../../components/Content'
import FlexCol from '../../../components/FlexCol'
import LoadingLogo from '../../../components/LoadingLogo'
import Text, { TextSecondary } from '../../../components/Text'
import WarningBox from '../../../components/Warning'
import { WalletContext } from '../../../providers/wallet'
import { getReceivingAddresses } from '../../../lib/operator'
import { prettyLongText } from '../../../lib/format'
import { sha256 } from '@noble/hashes/sha2.js'
import { bytesToHex } from '@noble/hashes/utils.js'
import { useTranslation } from '../../../providers/language'

export default function AppDfx() {
  const { svcWallet } = useContext(WalletContext)
  const { t } = useTranslation()

  const [offchainAddr, setOffchainAddr] = useState('')
  const [dfxUrl, setDfxUrl] = useState<string | null>(null)
  const [signing, setSigning] = useState(false)
  const [error, setError] = useState(false)

  useEffect(() => {
    if (!svcWallet) return
    let cancelled = false
    getReceivingAddresses(svcWallet)
      .then(({ offchainAddr: addr }) => {
        if (!cancelled) setOffchainAddr(addr)
      })
      .catch(() => {
        if (!cancelled) setError(true)
      })
    return () => {
      cancelled = true
    }
  }, [svcWallet])

  const handleConfirm = async () => {
    if (!svcWallet || !offchainAddr || signing) return
    setSigning(true)
    setError(false)
    try {
      const message = `By_signing_this_message,_you_confirm_that_you_are_the_sole_owner_of_the_provided_Blockchain_address._Your_ID:_${offchainAddr}`
      const messageHash = sha256(Uint8Array.from(new TextEncoder().encode(message)))
      const signatureBytes = await svcWallet.identity.signMessage(messageHash, 'ecdsa')
      const signature = bytesToHex(signatureBytes)

      setDfxUrl(
        `https://app.dfx.swiss/buy/?address=${encodeURIComponent(offchainAddr)}` +
          `&signature=${encodeURIComponent(signature)}&wallet=Arkade&headless=true`,
      )
    } catch {
      setError(true)
    } finally {
      setSigning(false)
    }
  }

  if (!offchainAddr && !error) return <LoadingLogo text={t('loading.connectingToDfx')} />

  if (!dfxUrl) {
    return (
      <>
        <Header text={t('apps.dfx')} back />
        <Content>
          <Padded>
            <FlexCol gap='1.25rem'>
              {error ? (
                <Text color='neutral-800' small thin wrap centered>
                  {t('apps.dfxConnectionFailed')}
                </Text>
              ) : (
                <>
                  <Text big bold>
                    {t('apps.dfxConsentTitle')}
                  </Text>
                  <TextSecondary wrap>{t('apps.dfxConsentBody')}</TextSecondary>
                  <WarningBox text={t('apps.dfxConsentAddress', { address: prettyLongText(offchainAddr, 10) })} />
                </>
              )}
            </FlexCol>
          </Padded>
        </Content>
        {!error ? (
          <ButtonsOnBottom>
            <Button
              label={t('apps.dfxConsentContinue')}
              onClick={handleConfirm}
              loading={signing}
              disabled={signing}
              testId='dfx-confirm-btn'
            />
          </ButtonsOnBottom>
        ) : null}
      </>
    )
  }

  return (
    <>
      <Header text={t('apps.dfx')} back />
      <Content>
        <Padded>
          <FlexCol gap='2rem' between>
            <iframe
              src={dfxUrl}
              title={t('apps.dfx')}
              style={{ height: '100%' }}
              allow='clipboard-write'
              referrerPolicy='strict-origin-when-cross-origin'
              sandbox='allow-scripts allow-forms allow-same-origin allow-popups allow-modals'
            />
          </FlexCol>
        </Padded>
      </Content>
    </>
  )
}
