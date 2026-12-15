import { useContext, useEffect, useState } from 'react'
import { BackupContext } from '../../providers/backup'
import Button from '../../components/Button'
import ButtonsOnBottom from '../../components/ButtonsOnBottom'
import Content from '../../components/Content'
import Padded from '../../components/Padded'
import ErrorMessage from '../../components/Error'
import { ConfigContext } from '../../providers/config'
import { getOperatorInfo, operatorErrorText } from '../../lib/operator'
import { WalletContext } from '../../providers/wallet'
import Header from './Header'
import WarningBox from '../../components/Warning'
import InputUrl from '../../components/InputUrl'
import FlexCol from '../../components/FlexCol'
import Scanner from '../../components/Scanner'
import { OperatorContext, OperatorInfo } from '../../providers/operator'
import { consoleError } from '../../lib/logs'
import LoadingLogo from '../../components/LoadingLogo'
import { isMainnet } from '../../lib/constants'
import { prettyLongText } from '../../lib/format'
import { useTranslation } from '../../providers/language'
import { isValidUrl } from '@/lib/validators'

const SERVER_PROBE_DEBOUNCE_MS = 400

export default function Operator() {
  const { operatorInfo } = useContext(OperatorContext)
  const { backupConfig } = useContext(BackupContext)
  const { config, updateConfig } = useContext(ConfigContext)
  const { svcWallet, resetWallet } = useContext(WalletContext)
  const { t } = useTranslation()

  const [operatorUrl, setOperatorUrl] = useState('')
  const [error, setError] = useState('')
  const [info, setInfo] = useState<OperatorInfo>()
  const [scan, setScan] = useState(false)
  const [loading, setLoading] = useState(false)

  const isValidOperatorUrl = (url: string) => {
    let fullUrl = url
    if (url.startsWith('localhost') || url.startsWith('127.0.0.1')) fullUrl = 'http://' + url
    else if (!url.startsWith('http')) fullUrl = 'https://' + url
    return isValidUrl(fullUrl)
  }

  useEffect(() => {
    setError(
      operatorInfo.unreachable
        ? operatorErrorText(operatorInfo, t('init.operatorUnreachable'), t('errors.outdatedWallet'))
        : '',
    )
  }, [operatorInfo.unreachable, operatorInfo.outdated, t])

  useEffect(() => {
    setInfo(undefined)
    if (!operatorUrl || !isValidOperatorUrl(operatorUrl)) {
      if (operatorUrl) setError('')
      return
    }
    // don't do anything if same operator
    if (operatorUrl === config.operatorUrl) {
      setError(t('settings.sameOperator'))
      return
    }
    setError('')
    let cancelled = false
    const targetUrl = operatorUrl
    const timer = setTimeout(() => {
      // test connection
      getOperatorInfo(targetUrl).then((resolved) => {
        if (cancelled) return
        setError(resolved.unreachable ? t('settings.unableToConnect') : '')
        setInfo(resolved.unreachable ? undefined : resolved)
      })
    }, SERVER_PROBE_DEBOUNCE_MS)
    return () => {
      cancelled = true
      clearTimeout(timer)
    }
  }, [operatorUrl, config.operatorUrl, t])

  if (!svcWallet) return <LoadingLogo text={t('common.loading')} />

  // Mirrors the Advanced menu filter: block direct navigation to this screen too,
  // but still allow recovery if the current mainnet operator is unreachable.
  const blocked = isMainnet(operatorInfo.network) && !operatorInfo.unreachable
  // Only trust a probe response whose URL still matches the current input.
  const matchedInfo = info && !info.unreachable && info.url === operatorUrl ? info : undefined
  const operatorFoundText = matchedInfo
    ? [
        t('settings.operatorFound'),
        matchedInfo.url,
        matchedInfo.network,
        matchedInfo.signerPubkey ? prettyLongText(matchedInfo.signerPubkey, 8) : '',
      ]
        .filter(Boolean)
        .join(' · ')
    : ''

  const handleConnect = async () => {
    if (blocked || !matchedInfo || Boolean(error)) return
    setLoading(true)
    try {
      await resetWallet()
      updateConfig({ ...config, operatorUrl: matchedInfo.url })
      await backupConfig({ ...config, operatorUrl: matchedInfo.url })
      location.reload() // reload app or else weird things happen
    } catch (err) {
      consoleError(err)
    } finally {
      setLoading(false)
    }
  }

  const handleEnter = () => {
    if (!matchedInfo || Boolean(error)) return
    handleConnect()
  }

  if (scan)
    return (
      <Scanner
        close={() => setScan(false)}
        label={t('settings.operatorUrl')}
        onData={(data) => {
          setOperatorUrl(data)
          setScan(false)
        }}
        onError={setError}
      />
    )

  if (blocked) {
    return (
      <>
        <Header text={t('settings.operator')} back />
        <Content>
          <Padded>
            <WarningBox text={t('settings.operatorUnavailableOnMainnet')} />
          </Padded>
        </Content>
      </>
    )
  }

  return (
    <>
      <Header text={t('settings.operator')} back />
      <Content>
        <Padded>
          <FlexCol>
            <InputUrl
              focus
              label={t('settings.operatorUrl')}
              onChange={setOperatorUrl}
              onEnter={handleEnter}
              openScan={() => setScan(true)}
              placeholder={config.operatorUrl}
            />
            <ErrorMessage error={Boolean(error)} text={error} />
            {matchedInfo && !error ? <WarningBox green text={operatorFoundText} /> : null}
            <WarningBox text={t('settings.operatorResetWarning')} />
          </FlexCol>
        </Padded>
      </Content>
      <ButtonsOnBottom>
        <Button
          onClick={handleConnect}
          label={t('settings.connectToOperator')}
          disabled={!matchedInfo || Boolean(error)}
          loading={loading}
        />
      </ButtonsOnBottom>
    </>
  )
}
