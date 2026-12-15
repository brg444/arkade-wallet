import { ReactNode, createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react'
import { readWalletFromStorage } from '../lib/storage'
import { ScheduledSession } from '@arkade-os/sdk'
import { type OperatorInfo, emptyOperatorInfo, getOperatorInfo } from '../lib/operator'
import { readAspInfoSnapshot, sameAspInfo, saveAspInfoSnapshot } from '../lib/bootCache'
import { gitCommit } from '../_gitCommit'
import { ConfigContext } from './config'

export type { OperatorInfo }

interface OperatorContextProps {
  operatorInfo: OperatorInfo
  calcBestMarketHour: (nextRollOver: number) => ScheduledSession | undefined
  calcNextMarketHour: (nextRollOver: number) => ScheduledSession | undefined
  setOperatorInfo: (info: OperatorInfo) => void
}

export const OperatorContext = createContext<OperatorContextProps>({
  operatorInfo: emptyOperatorInfo,
  calcBestMarketHour: () => undefined,
  calcNextMarketHour: () => undefined,
  setOperatorInfo: () => {},
})

export const OperatorProvider = ({ children }: { children: ReactNode }) => {
  const { config, configLoaded } = useContext(ConfigContext)

  const [operatorInfo, setOperatorInfo] = useState(emptyOperatorInfo)

  useEffect(() => {
    if (!config.operatorUrl || !configLoaded) return
    const url = config.operatorUrl
    let cancelled = false
    let checking = false
    let timer: ReturnType<typeof setTimeout>
    const check = async () => {
      if (checking) return
      checking = true
      clearTimeout(timer)
      const info = await getOperatorInfo(url).catch(() => ({ ...emptyOperatorInfo, unreachable: true, url }))
      if (cancelled) return
      checking = false
      const wallet = readWalletFromStorage()
      setOperatorInfo((previous) => {
        if (!info.retryable) {
          saveAspInfoSnapshot(info, gitCommit)
          return sameAspInfo(previous, info) ? previous : info
        }
        if (previous.url === url && previous.signerPubkey) {
          return { ...previous, unreachable: true, retryable: true, serviceStatus: {} }
        }
        const network = wallet?.operatorUrl && wallet.operatorUrl !== url ? '' : wallet?.network
        return { ...info, network: network || '' }
      })
      timer = setTimeout(check, info.unreachable ? 10_000 : 60_000)
    }
    const last = readAspInfoSnapshot(url, gitCommit)
    setOperatorInfo(last ?? emptyOperatorInfo)
    void check()
    window.addEventListener('online', check)
    return () => {
      cancelled = true
      clearTimeout(timer)
      window.removeEventListener('online', check)
    }
  }, [config.operatorUrl, configLoaded])

  const calcBestMarketHour = useCallback(
    (expiration: number): ScheduledSession | undefined => {
      if (!operatorInfo.scheduledSession) return undefined
      let startTime = operatorInfo.scheduledSession.nextStartTime
      if (startTime > expiration) return undefined
      const period = operatorInfo.scheduledSession.period
      if (period <= 0) return undefined
      // a period too small will result in too many iterations,
      // so we limit it to 3600 iterations to prevent performance issues
      const numberOfIterations = (BigInt(Math.trunc(expiration)) - startTime - 1n) / period
      if (numberOfIterations > 3600n) return undefined
      while (startTime + period < expiration) {
        startTime += period
      }
      return {
        ...operatorInfo.scheduledSession,
        nextStartTime: startTime,
        nextEndTime: startTime + operatorInfo.scheduledSession.duration,
      }
    },
    [operatorInfo.scheduledSession],
  )

  const calcNextMarketHour = useCallback(
    (expiration: number): ScheduledSession | undefined => {
      if (!operatorInfo.scheduledSession) return undefined
      const startTime = operatorInfo.scheduledSession.nextStartTime
      if (startTime > expiration) return undefined
      return {
        ...operatorInfo.scheduledSession,
        nextStartTime: startTime,
        nextEndTime: startTime + operatorInfo.scheduledSession.duration,
      }
    },
    [operatorInfo.scheduledSession],
  )

  const value = useMemo(
    () => ({
      operatorInfo,
      calcBestMarketHour,
      calcNextMarketHour,
      setOperatorInfo,
    }),
    [operatorInfo, calcBestMarketHour, calcNextMarketHour],
  )

  return <OperatorContext.Provider value={value}>{children}</OperatorContext.Provider>
}
