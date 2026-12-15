import { useContext, useEffect, useMemo, useRef, useState } from 'react'
import { generateMnemonic } from '@scure/bip39'
import { wordlist } from '@scure/bip39/wordlists/english'
import { PasskeyCancelled, PrfUnavailable, type ServiceWorkerWalletMode } from '@arkade-os/sdk'
import Button from '../../components/Button'
import { NavigationContext, Pages } from '../../providers/navigation'
import { OperatorContext } from '../../providers/operator'
import { operatorErrorText } from '../../lib/operator'
import ErrorMessage from '../../components/Error'
import { FlowContext } from '../../providers/flow'
import Content from '../../components/Content'
import Padded from '../../components/Padded'
import Text from '../../components/Text'
import FlexCol from '../../components/FlexCol'
import SheetModal from '../../components/SheetModal'
import { defaultPassword, isMainnet } from '../../lib/constants'
import { isBiometricsSupported } from '../../lib/biometrics'
import { createPasskeyWallet, loginWithPasskey, PasskeyNotConfirmed, type PasskeyWallet } from '../../lib/passkey'
import { consoleError } from '../../lib/logs'
import { OnboardStaggerChild } from '../../components/OnboardLoadIn'
import { motion } from 'framer-motion'
import { onboardStaggerContainer } from '../../lib/animations'
import { useReducedMotion } from '../../hooks/useReducedMotion'
import { WalletContext } from '../../providers/wallet'
import { DevModeContext } from '../../providers/devMode'
import Toggle from '../../components/Toggle'
import { useTranslation } from '../../providers/language'
import Glyph, { type GlyphName } from '../../icons/Glyph'
import { hapticSubtle } from '../../lib/haptics'

function Choice({
  icon,
  title,
  hint,
  disabled,
  onClick,
  testId,
}: {
  icon: GlyphName
  title: string
  hint: string
  disabled: boolean
  onClick: () => void
  testId: string
}) {
  return (
    <button type='button' className='onboard__choice' disabled={disabled} onClick={onClick} data-testid={testId}>
      <span className='onboard__choice-well' aria-hidden='true'>
        <Glyph name={icon} size={18} />
      </span>
      <span className='onboard__choice-text'>
        <span className='onboard__choice-title'>{title}</span>
        <span className='onboard__choice-hint'>{hint}</span>
      </span>
      <Glyph name='chevronRight' size={16} strokeWidth={2.25} className='text-ink-3' />
    </button>
  )
}

export default function Init() {
  const { operatorInfo } = useContext(OperatorContext)
  const { setInitInfo } = useContext(FlowContext)
  const { navigate } = useContext(NavigationContext)
  const { authState, wallet } = useContext(WalletContext)
  const { devMode, handleTap } = useContext(DevModeContext)

  const prefersReduced = useReducedMotion()
  const { t } = useTranslation()
  const [error, setError] = useState(false)
  const [showOtherOptions, setShowOtherOptions] = useState(false)
  const [showCreateOptions, setShowCreateOptions] = useState(false)
  const [passkeyError, setPasskeyError] = useState('')
  const [passkeyStep, setPasskeyStep] = useState<'intro' | 'waiting' | PasskeyWallet | null>(null)
  const [hdRotation, setHdRotation] = useState(false)
  const passkeyAttempt = useRef(0)
  const passkeySupported = useMemo(() => isBiometricsSupported(), [])

  const aspReady = !!operatorInfo.signerPubkey || operatorInfo.unreachable

  // A passkey result that lands after another setup started, or after Init unmounted, belongs to an abandoned
  // attempt; Connect's PRF branch drops any stored secret, so acting on it could delete that setup's words.
  const abandonPasskeyAttempt = () => {
    passkeyAttempt.current += 1
  }
  useEffect(() => abandonPasskeyAttempt, [])

  useEffect(() => {
    if (wallet.pubkey && authState === 'authenticated') navigate(Pages.Wallet)
  }, [wallet.pubkey, authState])

  useEffect(() => {
    setError(operatorInfo.unreachable)
  }, [operatorInfo.unreachable])

  const createWallet = (mode: ServiceWorkerWalletMode) => {
    abandonPasskeyAttempt()
    const mnemonic = generateMnemonic(wordlist)
    setInitInfo({ mnemonic, password: defaultPassword, restoring: false, walletMode: mode })
    navigate(Pages.InitConnect)
  }

  const handleNewWallet = () => {
    setShowOtherOptions(false)
    if (devMode) return setShowCreateOptions(true)
    createWallet('static')
  }

  const handleOldWallet = () => {
    setShowOtherOptions(false)
    abandonPasskeyAttempt()
    navigate(Pages.InitRestore)
  }

  const passkeyFailure = (err: unknown) => {
    if (err instanceof PasskeyNotConfirmed) return setPasskeyError(t('init.passkeyNotUsed', { name: err.passkeyName }))
    if (err instanceof PasskeyCancelled) return
    consoleError(err, 'passkey wallet failed')
    setPasskeyError(err instanceof PrfUnavailable ? t('init.passkeyHasNoWords') : t('init.passkeyFailed'))
  }

  const finishPasskeyWallet = (made: PasskeyWallet) => {
    const { passkeyId, passkeyRpId } = made
    if (made.prf) {
      setInitInfo({
        mnemonic: made.mnemonic,
        passkeyPrf: true,
        restoring: false,
        walletMode: 'static',
        passkeyUnlock: { passkeyPrf: true, passkeyId, passkeyRpId, lockedByBiometrics: false },
      })
    } else {
      setInitInfo({
        mnemonic: made.mnemonic,
        password: made.password,
        restoring: false,
        walletMode: 'static',
        passkeyUnlock: { lockedByBiometrics: true, passkeyId, passkeyRpId },
      })
    }
    navigate(Pages.InitConnect)
  }

  const handlePasskeyWallet = async () => {
    setPasskeyError('')
    setPasskeyStep('waiting')
    const attempt = ++passkeyAttempt.current
    try {
      const made = await createPasskeyWallet(isMainnet(operatorInfo.network))
      if (attempt !== passkeyAttempt.current) return
      if (made.prf) return finishPasskeyWallet(made)
      // Never fall back silently: this passkey can't restore the wallet anywhere else.
      setPasskeyStep(made)
    } catch (err) {
      if (attempt !== passkeyAttempt.current) return
      setPasskeyStep(null)
      passkeyFailure(err)
    }
  }

  const declinePasskeyFallback = (made: PasskeyWallet) => {
    setPasskeyStep(null)
    setPasskeyError(t('init.passkeyNotUsed', { name: made.passkeyName }))
  }
  const fallbackWallet = typeof passkeyStep === 'object' ? passkeyStep : null

  const handlePasskeyLogin = async () => {
    setPasskeyError('')
    const attempt = ++passkeyAttempt.current
    try {
      const found = await loginWithPasskey(isMainnet(operatorInfo.network))
      if (attempt !== passkeyAttempt.current) return
      const { passkeyId, passkeyRpId } = found
      setInitInfo({
        mnemonic: found.mnemonic,
        passkeyPrf: true,
        restoring: true,
        walletMode: 'static',
        passkeyUnlock: { passkeyPrf: true, passkeyId, passkeyRpId, lockedByBiometrics: false },
      })
      navigate(Pages.InitConnect)
    } catch (err) {
      if (attempt !== passkeyAttempt.current) return
      passkeyFailure(err)
    }
  }

  const stagger = prefersReduced ? undefined : onboardStaggerContainer
  const blocked = error || !aspReady
  const choose = (action: () => void) => () => {
    hapticSubtle()
    action()
  }

  const standardChoices = (sheet = false) => (
    <div className={sheet ? 'onboard__choices onboard__choices--sheet' : 'onboard__choices'}>
      <Choice
        icon='plus'
        title={t('init.createChoice')}
        hint={t('init.createChoiceHint')}
        disabled={blocked}
        onClick={choose(handleNewWallet)}
        testId='onboarding-create'
      />
      <Choice
        icon='restore'
        title={t('init.restoreChoice')}
        hint={t('init.restoreChoiceHint')}
        disabled={blocked}
        onClick={choose(handleOldWallet)}
        testId='onboarding-restore'
      />
    </div>
  )

  return (
    <>
      <Content>
        <Padded>
          <motion.div
            className='onboard'
            variants={stagger}
            initial={prefersReduced ? false : 'initial'}
            animate={prefersReduced ? undefined : 'animate'}
          >
            <OnboardStaggerChild>
              {/* Triple-tap the heading to toggle devMode (hidden gesture) */}
              <h1 className='onboard__title' onClick={handleTap} data-testid='onboarding-devmode-tap'>
                {t('init.setUpWallet')}
              </h1>
            </OnboardStaggerChild>
            {passkeySupported ? (
              <>
                <OnboardStaggerChild>
                  <div className='onboard__choices'>
                    <Choice
                      icon='shield'
                      title={t('init.createWithPasskey')}
                      hint={t('init.createPasskeyHint')}
                      disabled={blocked}
                      onClick={choose(() => {
                        setPasskeyError('')
                        setPasskeyStep('intro')
                      })}
                      testId='onboarding-passkey-create'
                    />
                    <Choice
                      icon='lock'
                      title={t('init.logInWithPasskey')}
                      hint={t('init.logInPasskeyHint')}
                      disabled={blocked}
                      onClick={choose(handlePasskeyLogin)}
                      testId='onboarding-passkey-login'
                    />
                  </div>
                </OnboardStaggerChild>
                <OnboardStaggerChild>
                  <button
                    type='button'
                    className='onboard__more'
                    aria-haspopup='dialog'
                    disabled={blocked}
                    onClick={choose(() => setShowOtherOptions(true))}
                    data-testid='onboarding-other-options'
                  >
                    <span>{t('init.otherOptions')}</span>
                    <Glyph name='chevronRight' size={15} strokeWidth={2.25} />
                  </button>
                </OnboardStaggerChild>
              </>
            ) : (
              <OnboardStaggerChild>{standardChoices()}</OnboardStaggerChild>
            )}
            <OnboardStaggerChild>
              <ErrorMessage text={passkeyError} error={Boolean(passkeyError)} />
              <ErrorMessage
                error={error}
                text={operatorErrorText(operatorInfo, t('init.operatorUnreachable'), t('errors.outdatedWallet'))}
              />
            </OnboardStaggerChild>
          </motion.div>
        </Padded>
      </Content>
      <SheetModal
        isOpen={showOtherOptions}
        onClose={() => setShowOtherOptions(false)}
        labelledBy='onboarding-other-options-title'
      >
        <div className='formats'>
          <h2 className='formats__title' id='onboarding-other-options-title'>
            {t('init.otherOptions')}
          </h2>
          <p className='formats__intro'>{t('init.otherOptionsHint')}</p>
          {standardChoices(true)}
        </div>
      </SheetModal>
      <SheetModal
        isOpen={passkeyStep === 'intro' || passkeyStep === 'waiting'}
        onClose={() => passkeyStep === 'intro' && setPasskeyStep(null)}
      >
        <FlexCol gap='1rem'>
          <Text>{t('init.createWithPasskey')}</Text>
          <Text color='neutral-800' thin wrap>
            {passkeyStep === 'waiting' ? t('init.waitingForPasskey') : t('init.passkeyIntro')}
          </Text>
          <Button loading={passkeyStep === 'waiting'} onClick={handlePasskeyWallet} label={t('init.createPasskey')} />
        </FlexCol>
      </SheetModal>
      <SheetModal isOpen={!!fallbackWallet} onClose={() => fallbackWallet && declinePasskeyFallback(fallbackWallet)}>
        {fallbackWallet ? (
          <FlexCol gap='1rem'>
            <Text wrap>{t('init.passkeyNoKeysTitle')}</Text>
            <Text color='neutral-800' thin wrap>
              {t('init.passkeyNoKeys')}
            </Text>
            <Button onClick={() => finishPasskeyWallet(fallbackWallet)} label={t('init.continueWithPasskey')} />
            <Button onClick={() => declinePasskeyFallback(fallbackWallet)} label={t('common.cancel')} secondary />
          </FlexCol>
        ) : null}
      </SheetModal>
      <SheetModal isOpen={showCreateOptions} onClose={() => setShowCreateOptions(false)}>
        <FlexCol gap='1rem'>
          <Text>{t('init.createWallet')}</Text>
          <Toggle
            checked={hdRotation}
            onClick={() => setHdRotation((v) => !v)}
            text={t('init.rotateReceiveAddresses')}
            subtext={t('init.rotateReceiveSubtext')}
            testId='toggle-hd-rotation'
          />
          <Button label={t('init.createWallet')} onClick={() => createWallet(hdRotation ? 'hd' : 'static')} />
        </FlexCol>
      </SheetModal>
    </>
  )
}
