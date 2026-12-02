import { useContext, useEffect, useState } from 'react'
import { BackupContext } from '../../providers/backup'
import Button from '../../components/Button'
import ButtonsOnBottom from '../../components/ButtonsOnBottom'
import Content from '../../components/Content'
import Padded from '../../components/Padded'
import ErrorMessage from '../../components/Error'
import { ConfigContext } from '../../providers/config'
import { getAspInfo, aspErrorText } from '../../lib/asp'
import { WalletContext } from '../../providers/wallet'
import Header from './Header'
import WarningBox from '../../components/Warning'
import InputUrl from '../../components/InputUrl'
import FlexCol from '../../components/FlexCol'
import Scanner from '../../components/Scanner'
import { AspContext, AspInfo } from '../../providers/asp'
import { consoleError } from '../../lib/logs'
import LoadingLogo from '../../components/LoadingLogo'
import { isMainnet } from '../../lib/constants'
import { prettyLongText } from '../../lib/format'
import { useTranslation } from '../../providers/language'
import { isValidUrl } from '@/lib/validators'

const SERVER_PROBE_DEBOUNCE_MS = 400

export default function Server() {
  const { aspInfo } = useContext(AspContext)
  const { backupConfig } = useContext(BackupContext)
  const { config, updateConfig } = useContext(ConfigContext)
  const { svcWallet, resetWallet } = useContext(WalletContext)
  const { t } = useTranslation()

  const [aspUrl, setAspUrl] = useState('')
  const [error, setError] = useState('')
  const [info, setInfo] = useState<AspInfo>()
  const [scan, setScan] = useState(false)
  const [loading, setLoading] = useState(false)

  const isValidServerUrl = (url: string) => {
    let fullUrl = url
    if (url.startsWith('localhost') || url.startsWith('127.0.0.1')) fullUrl = 'http://' + url
    else if (!url.startsWith('http')) fullUrl = 'https://' + url
    return isValidUrl(fullUrl)
  }

  useEffect(() => {
    setError(
      aspInfo.unreachable ? aspErrorText(aspInfo, t('init.arkadeServerUnreachable'), t('errors.outdatedWallet')) : '',
    )
  }, [aspInfo.unreachable, aspInfo.outdated, t])

  useEffect(() => {
    setInfo(undefined)
    if (!aspUrl || !isValidServerUrl(aspUrl)) {
      if (aspUrl) setError('')
      return
    }
    // don't do anything if same server
    if (aspUrl === config.aspUrl) {
      setError(t('settings.sameServer'))
      return
    }
    setError('')
    let cancelled = false
    const targetUrl = aspUrl
    const timer = setTimeout(() => {
      // test connection
      getAspInfo(targetUrl).then((resolved) => {
        if (cancelled) return
        setError(resolved.unreachable ? t('settings.unableToConnect') : '')
        setInfo(resolved.unreachable ? undefined : resolved)
      })
    }, SERVER_PROBE_DEBOUNCE_MS)
    return () => {
      cancelled = true
      clearTimeout(timer)
    }
  }, [aspUrl, config.aspUrl, t])

  if (!svcWallet) return <LoadingLogo text={t('common.loading')} />

  // Mirrors the Advanced menu filter: block direct navigation to this screen too,
  // but still allow recovery if the current mainnet server is unreachable.
  const blocked = isMainnet(aspInfo.network) && !aspInfo.unreachable
  // Only trust a probe response whose URL still matches the current input.
  const matchedInfo = info && !info.unreachable && info.url === aspUrl ? info : undefined
  const serverFoundText = matchedInfo
    ? [
        t('settings.serverFound'),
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
      updateConfig({ ...config, aspUrl: matchedInfo.url })
      await backupConfig({ ...config, aspUrl: matchedInfo.url })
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
        label={t('settings.serverUrl')}
        onData={(data) => {
          setAspUrl(data)
          setScan(false)
        }}
        onError={setError}
      />
    )

  if (blocked) {
    return (
      <>
        <Header text={t('settings.server')} back />
        <Content>
          <Padded>
            <WarningBox text={t('settings.serverUnavailableOnMainnet')} />
          </Padded>
        </Content>
      </>
    )
  }

  return (
    <>
      <Header text={t('settings.server')} back />
      <Content>
        <Padded>
          <FlexCol>
            <InputUrl
              focus
              label={t('settings.serverUrl')}
              onChange={setAspUrl}
              onEnter={handleEnter}
              openScan={() => setScan(true)}
              placeholder={config.aspUrl}
            />
            <ErrorMessage error={Boolean(error)} text={error} />
            {matchedInfo && !error ? <WarningBox green text={serverFoundText} /> : null}
            <WarningBox text={t('settings.serverResetWarning')} />
          </FlexCol>
        </Padded>
      </Content>
      <ButtonsOnBottom>
        <Button
          onClick={handleConnect}
          label={t('settings.connectToServer')}
          disabled={!matchedInfo || Boolean(error)}
          loading={loading}
        />
      </ButtonsOnBottom>
    </>
  )
}
