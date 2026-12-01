import { ReactNode, createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react'
import { ScheduledSession } from '@arkade-os/sdk'
import { type AspInfo, emptyAspInfo, getAspInfo } from '../lib/asp'
import { readAspInfoSnapshot, sameAspInfo, saveAspInfoSnapshot } from '../lib/bootCache'
import { gitCommit } from '../_gitCommit'
import { ConfigContext } from './config'

export type { AspInfo }

interface AspContextProps {
  aspInfo: AspInfo
  calcBestMarketHour: (nextRollOver: number) => ScheduledSession | undefined
  calcNextMarketHour: (nextRollOver: number) => ScheduledSession | undefined
  setAspInfo: (info: AspInfo) => void
}

export const AspContext = createContext<AspContextProps>({
  aspInfo: emptyAspInfo,
  calcBestMarketHour: () => undefined,
  calcNextMarketHour: () => undefined,
  setAspInfo: () => {},
})

export const AspProvider = ({ children }: { children: ReactNode }) => {
  const { config, configLoaded } = useContext(ConfigContext)

  const [aspInfo, setAspInfo] = useState(emptyAspInfo)

  useEffect(() => {
    if (!config.aspUrl || !configLoaded) return
    // Start from this server's last answer, so a returning wallet does not wait a round trip
    // before it can begin to load. The live answer replaces it, and a failed one still reads as
    // unreachable. Nothing is signed against it: the worker asks the server itself.
    const last = readAspInfoSnapshot(config.aspUrl, gitCommit)
    if (last) setAspInfo(last)
    getAspInfo(config.aspUrl)
      .then((info) => {
        // An answer that matches the cached one keeps its object, so nothing that depends on
        // `aspInfo` runs again for a change that did not happen.
        setAspInfo((current) => (sameAspInfo(current, info) ? current : info))
        saveAspInfoSnapshot(info, gitCommit)
      })
      .catch(() => {
        setAspInfo({ ...emptyAspInfo, unreachable: true })
      })
  }, [config.aspUrl, configLoaded])

  const calcBestMarketHour = useCallback(
    (expiration: number): ScheduledSession | undefined => {
      if (!aspInfo.scheduledSession) return undefined
      let startTime = aspInfo.scheduledSession.nextStartTime
      if (startTime > expiration) return undefined
      const period = aspInfo.scheduledSession.period
      if (period <= 0) return undefined
      // Cap loop iterations to avoid pathological tiny periods.
      const numberOfIterations = (BigInt(Math.trunc(expiration)) - startTime - 1n) / period
      if (numberOfIterations > 3600n) return undefined
      while (startTime + period < expiration) {
        startTime += period
      }
      return {
        ...aspInfo.scheduledSession,
        nextStartTime: startTime,
        nextEndTime: startTime + aspInfo.scheduledSession.duration,
      }
    },
    [aspInfo.scheduledSession],
  )

  const calcNextMarketHour = useCallback(
    (expiration: number): ScheduledSession | undefined => {
      if (!aspInfo.scheduledSession) return undefined
      const startTime = aspInfo.scheduledSession.nextStartTime
      if (startTime > expiration) return undefined
      return {
        ...aspInfo.scheduledSession,
        nextStartTime: startTime,
        nextEndTime: startTime + aspInfo.scheduledSession.duration,
      }
    },
    [aspInfo.scheduledSession],
  )

  const value = useMemo(
    () => ({ aspInfo, calcBestMarketHour, calcNextMarketHour, setAspInfo }),
    [aspInfo, calcBestMarketHour, calcNextMarketHour],
  )

  return <AspContext.Provider value={value}>{children}</AspContext.Provider>
}
