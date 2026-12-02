import { ReactNode, createContext, useCallback, useContext, useMemo } from 'react'
import { ConfigContext } from './config'
import { sendNotification } from '../lib/notifications'
import { prettyNumber } from '../lib/format'

interface NotificationsContextProps {
  notifyPaymentReceived: (s: number, assetLabel?: string) => void
  notifyPaymentSent: (s: number) => void
  notifyVtxosRollover: () => void
  notifyTxSettled: () => void
}

export const NotificationsContext = createContext<NotificationsContextProps>({
  notifyPaymentReceived: () => {},
  notifyPaymentSent: () => {},
  notifyVtxosRollover: () => {},
  notifyTxSettled: () => {},
})

export const NotificationsProvider = ({ children }: { children: ReactNode }) => {
  const { config } = useContext(ConfigContext)
  const notificationsEnabled = config.notifications

  const sendSystemNotification = useCallback(
    (title: string, body: string) => {
      if (!notificationsEnabled) return
      sendNotification(title, body)
    },
    [notificationsEnabled],
  )

  const notifyPaymentReceived = useCallback(
    (sats: number, assetLabel?: string) => {
      const body = assetLabel ? `You received ${assetLabel}` : `You received ${prettyNumber(sats)} sats`
      const title = 'Payment received'
      sendSystemNotification(title, body)
    },
    [sendSystemNotification],
  )

  const notifyPaymentSent = useCallback(
    (sats: number) => {
      const body = `You sent ${prettyNumber(sats)} sats`
      const title = 'Payment sent'
      sendSystemNotification(title, body)
    },
    [sendSystemNotification],
  )

  const notifyTxSettled = useCallback(() => {
    const body = `All preconfirmed transactions were settled`
    const title = 'Transactions settled'
    sendSystemNotification(title, body)
  }, [sendSystemNotification])

  const notifyVtxosRollover = useCallback(() => {
    const body = 'All VTXOs were rolled over'
    const title = 'Vtxos rolled over'
    sendSystemNotification(title, body)
  }, [sendSystemNotification])

  const value = useMemo(
    () => ({
      notifyPaymentReceived,
      notifyPaymentSent,
      notifyVtxosRollover,
      notifyTxSettled,
    }),
    [notifyPaymentReceived, notifyPaymentSent, notifyVtxosRollover, notifyTxSettled],
  )

  return <NotificationsContext.Provider value={value}>{children}</NotificationsContext.Provider>
}
