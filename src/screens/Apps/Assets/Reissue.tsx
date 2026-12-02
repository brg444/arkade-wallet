import { useCallback, useContext, useRef, useState } from 'react'
import Button from '../../../components/Button'
import ButtonsOnBottom from '../../../components/ButtonsOnBottom'
import Content from '../../../components/Content'
import ErrorMessage from '../../../components/Error'
import FlexCol from '../../../components/FlexCol'
import FlexRow from '../../../components/FlexRow'
import Header from '../../../components/Header'
import LoadingLogo from '../../../components/LoadingLogo'
import Modal from '../../../components/Modal'
import Padded from '../../../components/Padded'
import Shadow from '../../../components/Shadow'
import Text from '../../../components/Text'
import AssetAvatar from '../../../components/AssetAvatar'
import { NavigationContext, Pages } from '../../../providers/navigation'
import { FlowContext } from '../../../providers/flow'
import { WalletContext } from '../../../providers/wallet'
import { consoleError } from '../../../lib/logs'
import { extractError } from '../../../lib/error'
import Input from '../../../components/Input'
import { prettyAssetAmount, unitsToAtomic } from '../../../lib/assets'
import {
  clearPendingAssetOp,
  isUncertainAssetOpError,
  readPendingAssetOp,
  savePendingAssetOp,
  type PendingAssetOp,
} from '../../../lib/assetMintRecovery'
import { saveTransactionActivityMetadata } from '../../../lib/storage'
import { useTranslation } from '../../../providers/language'

export default function AppAssetReissue() {
  const { navigate, replace } = useContext(NavigationContext)
  const { assetInfo } = useContext(FlowContext)
  const { assetBalances, svcWallet, reloadWallet } = useContext(WalletContext)
  const { t } = useTranslation()

  const [amountText, setAmountText] = useState('')
  const [amount, setAmount] = useState(BigInt(0))
  const [error, setError] = useState('')
  const [processing, setProcessing] = useState(false)
  const [opDone, setOpDone] = useState(false)
  const pendingNav = useRef<() => void>()
  const pendingConfirm = useRef(false)
  const [showConfirm, setShowConfirm] = useState(false)
  const [pendingOp, setPendingOp] = useState<{ op: PendingAssetOp | null; error: string }>(() => {
    try {
      return { op: readPendingAssetOp('reissue', assetInfo.assetId), error: '' }
    } catch (err) {
      return { op: null, error: extractError(err) }
    }
  })

  const name = assetInfo.metadata?.name ?? t('mint.unknown')
  const ticker = assetInfo.metadata?.ticker ?? ''
  const icon = assetInfo.metadata?.icon
  const decimals = assetInfo.metadata?.decimals ?? 0
  const balance = assetBalances.find((a) => a.assetId === assetInfo.assetId)?.amount ?? BigInt(0)

  const handleAmountChange = (value: string) => {
    setAmountText(value)
    const cents = unitsToAtomic(value, decimals)
    setAmount(cents)
  }

  const handleReissueRequest = () => {
    if (!assetInfo.assetId) {
      setError(t('mint.assetIdRequired'))
      return
    }
    if (!amount || amount <= 0) {
      setError(t('mint.amountMustBePositive'))
      return
    }
    setError('')
    setShowConfirm(true)
  }

  const processReissue = async () => {
    if (!svcWallet) return
    setShowConfirm(false)
    setProcessing(true)
    setError('')

    const record: PendingAssetOp = {
      op: 'reissue',
      assetId: assetInfo.assetId,
      amount: amount.toString(),
      label: ticker || name,
      createdAt: Date.now(),
    }
    savePendingAssetOp(record)

    try {
      const txid = await svcWallet.assetManager.reissue({ assetId: assetInfo.assetId, amount })
      clearPendingAssetOp()
      saveTransactionActivityMetadata(txid, { assetAction: 'reissued' })
      await reloadWallet()
      pendingNav.current = () => replace(Pages.AppAssetDetail, Pages.AppAssets)
      setOpDone(true)
    } catch (err) {
      consoleError(err, 'error reissuing asset')
      if (isUncertainAssetOpError(err)) {
        setAmount(BigInt(0))
        setAmountText('')
        setError(extractError(err))
        setPendingOp({ op: record, error: '' })
        setProcessing(false)
        void reloadWallet?.().catch(consoleError)
        return
      }
      clearPendingAssetOp()
      setError(extractError(err))
      setProcessing(false)
    }
  }

  const handleReissueConfirm = () => {
    pendingConfirm.current = true
    setShowConfirm(false)
  }

  const handleConfirmExitComplete = () => {
    if (!pendingConfirm.current) return
    pendingConfirm.current = false
    void processReissue()
  }

  const handleExitComplete = useCallback(() => {
    pendingNav.current?.()
  }, [])

  if (processing || opDone)
    return (
      <LoadingLogo text={t('loading.reissuing')} done={opDone} exitMode='fly-up' onExitComplete={handleExitComplete} />
    )

  if (pendingOp.op || pendingOp.error) {
    return (
      <>
        <Header text={t('mint.reissueTitle', { ticker: ticker || name })} back />
        <Content>
          <Padded>
            <FlexCol gap='1rem'>
              <ErrorMessage error={Boolean(error || pendingOp.error)} text={error || pendingOp.error} />
              <Text>{t('mint.opOutcomeUnknown')}</Text>
            </FlexCol>
          </Padded>
        </Content>
        <ButtonsOnBottom>
          <Button label={t('mint.viewActivity')} onClick={() => navigate(Pages.Activity)} />
          <Button
            secondary
            label={t('mint.discardOp')}
            onClick={() => {
              if (!window.confirm(t('mint.discardOpWarning'))) return
              clearPendingAssetOp()
              setPendingOp({ op: null, error: '' })
              setError('')
            }}
          />
        </ButtonsOnBottom>
      </>
    )
  }

  return (
    <>
      <Header text={t('mint.reissueTitle', { ticker: ticker || name })} back />
      <Modal
        label={t('mint.confirmReissue')}
        open={showConfirm}
        onOpenChange={setShowConfirm}
        onExitComplete={handleConfirmExitComplete}
      >
        <FlexCol gap='1.5rem'>
          <FlexCol centered gap='0.5rem'>
            <Text big bold>
              {t('mint.confirmReissue')}
            </Text>
            <Text centered wrap color='neutral-500'>
              {t('mint.reissueWarning', { amount: prettyAssetAmount(amount, decimals), ticker: ticker || name })}
            </Text>
          </FlexCol>
          <FlexRow>
            <Button onClick={() => setShowConfirm(false)} label={t('common.cancel')} secondary />
            <Button onClick={handleReissueConfirm} label={t('mint.reissue')} />
          </FlexRow>
        </FlexCol>
      </Modal>
      <Content>
        <Padded>
          <FlexCol gap='1rem'>
            <ErrorMessage error={Boolean(error)} text={error} />
            <Shadow border>
              <FlexRow between padding='0.75rem'>
                <div style={{ display: 'flex', alignItems: 'center', gap: '.5rem' }}>
                  <AssetAvatar icon={icon} ticker={ticker} size={32} />
                  <FlexCol gap='0'>
                    <Text bold>{name}</Text>
                    <Text color='neutral-500' smaller>
                      {ticker}
                    </Text>
                  </FlexCol>
                </div>
                <Text>
                  {prettyAssetAmount(balance, decimals)} {ticker}
                </Text>
              </FlexRow>
            </Shadow>
            <Input
              min='0'
              type='number'
              placeholder='1000'
              testId='asset-amount'
              label={t('mint.additionalAmount')}
              value={amountText}
              onChange={handleAmountChange}
            />
          </FlexCol>
        </Padded>
      </Content>
      <ButtonsOnBottom>
        <Button label={t('mint.reissue')} onClick={handleReissueRequest} disabled={!amount} />
      </ButtonsOnBottom>
    </>
  )
}
