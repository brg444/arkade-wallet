import { toXOnlySignerHex } from '@arkade-os/sdk'
import { useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react'
import { OperatorContext } from '../providers/operator'
import { WalletContext } from '../providers/wallet'
import { consoleError } from '../lib/logs'
import {
  btcUsdCents,
  createWalletSovereignService,
  fetchSurface,
  isWatched,
  recoverAnnouncement,
  SovereignFundingUncertain,
  type ChainUpdate,
  type FirmQuote,
  type OptionTerms,
  type QuoteResult,
  type RefundVoidResult,
  type SettleVaultOutcome,
  type SurfacePoint,
  type WalletSovereignService,
} from '../lib/sovereign/adapter'
import { getSovereignConfig, type SovereignWalletConfig } from '../lib/sovereign/config'
import {
  isActiveSovereignPosition,
  readSovereignPositions,
  removeSovereignPosition,
  upsertSovereignPosition,
  writeSovereignPositions,
  type WalletSovereignPosition,
} from '../lib/sovereign/storage'

const DERIBIT_POLL_MS = 30_000
const POSITION_REFRESH_MS = 15_000

export interface UseSovereignResult {
  config: SovereignWalletConfig
  ready: boolean
  sovereignAddress: string
  sovereignPkScript: string
  signerPubkey: string
  addressError: string | null
  spotCents: number | null
  surface: SurfacePoint[] | null
  surfaceLoading: boolean
  surfaceUnavailable: boolean
  positions: WalletSovereignPosition[]
  activeCount: number
  refreshPositions: () => Promise<void>
  requestQuotes: (terms: OptionTerms) => Promise<QuoteResult>
  fundQuote: (quote: FirmQuote, spotCents: number, notional: bigint) => Promise<WalletSovereignPosition>
  cancelPosition: (pos: WalletSovereignPosition) => Promise<WalletSovereignPosition>
  settlePosition: (
    pos: WalletSovereignPosition,
  ) => Promise<{ outcome: SettleVaultOutcome; position: WalletSovereignPosition }>
  refundVoidPosition: (pos: WalletSovereignPosition) => Promise<RefundVoidResult>
  reboardPosition: (
    pos: WalletSovereignPosition,
  ) => Promise<{ result: 'reboarded'; commitmentTxid: string; intentId: string } | { result: 'missing' }>
  forgetPosition: (pos: WalletSovereignPosition) => Promise<{ removed: boolean }>
}

export function useSovereign(): UseSovereignResult {
  const { operatorInfo } = useContext(OperatorContext)
  const { balance, initialized, reloadWallet, svcWallet, txs, wallet } = useContext(WalletContext)

  const config = useMemo(
    () => getSovereignConfig(operatorInfo.network, operatorInfo.url || undefined),
    [operatorInfo.network, operatorInfo.url],
  )

  const signerPubkey = useMemo(() => {
    if (!wallet.pubkey) return ''
    try {
      return toXOnlySignerHex(wallet.pubkey).toLowerCase()
    } catch {
      return ''
    }
  }, [wallet.pubkey])

  const [service, setService] = useState<WalletSovereignService | null>(null)
  const [sovereignAddress, setSovereignAddress] = useState('')
  const [sovereignPkScript, setSovereignPkScript] = useState('')
  const [displayedAddress, setDisplayedAddress] = useState('')
  const [displayedPkScript, setDisplayedPkScript] = useState('')
  const [addressError, setAddressError] = useState<string | null>(null)
  const [spotCents, setSpotCents] = useState<number | null>(null)
  const [surface, setSurface] = useState<SurfacePoint[] | null>(null)
  const [surfaceLoading, setSurfaceLoading] = useState(true)
  const [surfaceUnavailable, setSurfaceUnavailable] = useState(false)
  const [positions, setPositions] = useState<WalletSovereignPosition[]>([])
  const positionsRef = useRef(positions)
  positionsRef.current = positions

  const scopeKey = signerPubkey ? `${config.profile.id}:${signerPubkey}` : ''
  const scopeKeyRef = useRef(scopeKey)
  scopeKeyRef.current = scopeKey

  // Lazily create a session-scoped service while Options is mounted, and dispose it on
  // unmount, wallet lock/reset (`!initialized || !svcWallet`), or network switch (`config`).
  useEffect(() => {
    if (!config.enabled || !initialized || !svcWallet) {
      setService(null)
      return
    }
    const next = createWalletSovereignService(config, svcWallet)
    setService(next)
    return () => {
      next.dispose()
      setService((cur) => (cur === next ? null : cur))
    }
  }, [config, initialized, svcWallet])

  // Resolve canonical baseline DefaultVtxo address (works identically across Static, Delegate, HD)
  // plus the active displayed address so positions opened in standalone Sovereign with a delegate
  // address are also recovered and permissionlessly settled.
  useEffect(() => {
    if (!service || !signerPubkey) {
      setSovereignAddress('')
      setSovereignPkScript('')
      setDisplayedAddress('')
      setDisplayedPkScript('')
      setAddressError(null)
      return
    }
    let cancelled = false
    service
      .resolveAddress(signerPubkey)
      .then((resolved) => {
        if (cancelled) return
        setSovereignAddress(resolved.address)
        setSovereignPkScript(resolved.pkScript)
        setDisplayedAddress(resolved.displayedAddress)
        setDisplayedPkScript(resolved.displayedPkScript)
        setAddressError(null)
      })
      .catch((err) => {
        if (cancelled) return
        setSovereignAddress('')
        setSovereignPkScript('')
        setDisplayedAddress('')
        setDisplayedPkScript('')
        setAddressError(err instanceof Error ? err.message : String(err))
      })
    return () => {
      cancelled = true
    }
  }, [service, signerPubkey])

  // Load persisted positions keyed strictly by x-only pubkey.
  useEffect(() => {
    if (!signerPubkey) {
      positionsRef.current = []
      setPositions([])
      return
    }
    const loaded = readSovereignPositions(config.profile.id, signerPubkey)
    positionsRef.current = loaded
    setPositions(loaded)
  }, [config.profile.id, signerPubkey])

  const savePosition = useCallback(
    (next: WalletSovereignPosition) => {
      const updated = upsertSovereignPosition(positionsRef.current, next)
      positionsRef.current = updated
      if (signerPubkey) writeSovereignPositions(config.profile.id, signerPubkey, updated)
      setPositions(updated)
    },
    [config.profile.id, signerPubkey],
  )

  const dropPosition = useCallback(
    (rfqId: string) => {
      const updated = removeSovereignPosition(positionsRef.current, rfqId)
      positionsRef.current = updated
      if (signerPubkey) writeSovereignPositions(config.profile.id, signerPubkey, updated)
      setPositions(updated)
    },
    [config.profile.id, signerPubkey],
  )

  // Poll Deribit spot + options surface every 30s while visible; explicitly flag surfaceUnavailable on failure.
  useEffect(() => {
    if (!config.enabled) return
    let active = true
    const poll = async () => {
      const controller = new AbortController()
      const nowSec = Math.floor(Date.now() / 1000)
      const [spotBig, pts] = await Promise.all([
        btcUsdCents(controller.signal).catch(() => null),
        fetchSurface(nowSec).catch(() => null),
      ])
      if (!active) return
      const nextSpot = spotBig !== null ? Number(spotBig) : null
      const nextSurface = pts && pts.length > 0 ? pts : null
      if (nextSpot !== null) setSpotCents(nextSpot)
      if (nextSurface !== null) setSurface(nextSurface)
      setSurfaceUnavailable(nextSpot === null || nextSurface === null)
      setSurfaceLoading(false)
    }
    void poll()
    const id = setInterval(() => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
      void poll()
    }, DERIBIT_POLL_MS)
    return () => {
      active = false
      clearInterval(id)
    }
  }, [config.enabled])

  const refreshingRef = useRef(false)
  const refreshQueuedRef = useRef(false)

  const refreshPositions = useCallback(async () => {
    if (!service) return
    if (refreshingRef.current) {
      refreshQueuedRef.current = true
      return
    }
    refreshingRef.current = true
    try {
      let passes = 0
      let runAgain = true
      while (runAgain && passes < 2) {
        passes += 1
        runAgain = false
        refreshQueuedRef.current = false
        const currentScope = scopeKeyRef.current
        const watched = positionsRef.current.filter((p) => isWatched(p))
        if (watched.length > 0) {
          let anySettled = false
          const results = await Promise.all(
            watched.map((pos) =>
              service.refreshPosition(pos).catch((err) => {
                consoleError(err, 'sovereign refresh failed')
                return { dropped: false, changed: false, settledNow: false, position: pos }
              }),
            ),
          )
          if (scopeKeyRef.current !== currentScope) break
          let next = positionsRef.current
          let anyChanged = false
          for (const res of results) {
            if (res.dropped) {
              next = removeSovereignPosition(next, res.position.rfqId)
              anyChanged = true
            } else if (res.changed) {
              next = upsertSovereignPosition(next, res.position)
              anyChanged = true
            }
            if (res.settledNow) anySettled = true
          }
          if (anyChanged) {
            positionsRef.current = next
            if (signerPubkey) writeSovereignPositions(config.profile.id, signerPubkey, next)
            setPositions(next)
          }
          if (anySettled) reloadWallet().catch(consoleError)
        }
        if (refreshQueuedRef.current) runAgain = true
      }
    } finally {
      refreshingRef.current = false
      refreshQueuedRef.current = false
    }
  }, [config.profile.id, reloadWallet, service, signerPubkey])

  // NIP-78 recovery filtered by pinned desk authors, verified locally via client SDK.
  // Watches both the canonical baseline pkScript and (when delegate mode is active) the displayed
  // wallet pkScript so vaults opened in the standalone Sovereign app are also recovered & settled.
  useEffect(() => {
    if (!service || !config.rfqReady || !sovereignPkScript || !sovereignAddress || !signerPubkey) return
    const targets: { address: string; pkScript: string }[] = [
      { address: sovereignAddress, pkScript: sovereignPkScript },
    ]
    if (displayedPkScript && displayedAddress && displayedPkScript !== sovereignPkScript) {
      targets.push({ address: displayedAddress, pkScript: displayedPkScript })
    }
    const subs = targets.map((target, index) =>
      service.watchAnnouncements(
        target.pkScript,
        (announcement) => {
          const merged = recoverAnnouncement(positionsRef.current, announcement, {
            address: target.address,
            pubkey: signerPubkey,
            pkScript: target.pkScript,
          })
          if (!merged.added && !merged.updated) return
          const next: WalletSovereignPosition[] = merged.positions.map((p) => ({
            ...p,
            network: (p as WalletSovereignPosition).network ?? config.profile.id,
          }))
          positionsRef.current = next
          writeSovereignPositions(config.profile.id, signerPubkey, next)
          setPositions(next)
          void refreshPositions()
        },
        index === 0 ? signerPubkey : undefined,
      ),
    )
    return () => {
      for (const sub of subs) sub.close()
    }
  }, [
    config.profile.id,
    config.rfqReady,
    displayedAddress,
    displayedPkScript,
    refreshPositions,
    service,
    signerPubkey,
    sovereignAddress,
    sovereignPkScript,
  ])

  const watchKey = useMemo(
    () =>
      positions
        .filter((p) => isWatched(p))
        .map((p) => `${p.rfqId}:${p.status}:${p.vaultAddress}`)
        .join(','),
    [positions],
  )

  // Live contract event watching for open positions.
  useEffect(() => {
    if (!service || !watchKey) return
    const controller = new AbortController()
    const currentWatched = positionsRef.current.filter((p) => isWatched(p))
    const onUpdate = (pos: WalletSovereignPosition, update: ChainUpdate) => {
      if (controller.signal.aborted) return
      const latest = positionsRef.current.find((item) => item.rfqId === pos.rfqId) ?? pos
      const applied = service.applyChainUpdate(latest, update)
      if (applied.action === 'drop') {
        dropPosition(latest.rfqId)
        return
      }
      if (applied.action === 'update' && applied.changed) {
        savePosition(applied.position)
        if (
          applied.position.status === 'active' ||
          applied.position.status === 'settled' ||
          applied.position.status === 'returned' ||
          applied.position.status === 'refunded'
        ) {
          reloadWallet().catch(consoleError)
        }
      }
    }
    void service.watchRows(currentWatched, onUpdate, controller.signal).catch((err) => {
      if (!controller.signal.aborted) consoleError(err, 'sovereign watchRows failed')
    })
    return () => {
      controller.abort()
    }
  }, [dropPosition, reloadWallet, savePosition, service, watchKey])

  // Immediate refresh when watched list changes or wallet balance/history updates.
  useEffect(() => {
    if (!service || !watchKey) return
    void refreshPositions()
  }, [balance, refreshPositions, service, txs.length, watchKey])

  // 15s visible-tab refresh + foreground/focus refresh.
  useEffect(() => {
    if (!service) return
    const id = setInterval(() => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
      void refreshPositions()
    }, POSITION_REFRESH_MS)
    const onVisible = () => {
      if (document.visibilityState === 'visible') void refreshPositions()
    }
    const onFocus = () => void refreshPositions()
    document.addEventListener('visibilitychange', onVisible)
    window.addEventListener('focus', onFocus)
    return () => {
      clearInterval(id)
      document.removeEventListener('visibilitychange', onVisible)
      window.removeEventListener('focus', onFocus)
    }
  }, [refreshPositions, service])

  const requestQuotes = useCallback(
    async (terms: OptionTerms) => {
      if (!service) throw new Error('Options service is not ready')
      if (!sovereignAddress || !signerPubkey) {
        throw new Error(addressError || 'Wallet options address is not ready yet')
      }
      return service.requestQuotes(terms, sovereignAddress, signerPubkey)
    },
    [addressError, service, signerPubkey, sovereignAddress],
  )

  const fundQuote = useCallback(
    async (quote: FirmQuote, spot: number, notional: bigint) => {
      if (!service) throw new Error('Options service is not ready')
      try {
        const funded = await service.fundQuote(quote, spot, notional, {
          onBeforeSend: savePosition,
          onPreSubmitFailed: (openPos) => dropPosition(openPos.rfqId),
        })
        savePosition(funded)
        reloadWallet().catch(consoleError)
        return funded
      } catch (err) {
        if (err instanceof SovereignFundingUncertain) {
          savePosition(err.position)
          void refreshPositions()
        }
        throw err
      }
    },
    [dropPosition, refreshPositions, reloadWallet, savePosition, service],
  )

  const cancelPosition = useCallback(
    async (pos: WalletSovereignPosition) => {
      if (!service) throw new Error('Options service is not ready')
      const { position: updated } = await service.cancelPosition(pos)
      savePosition(updated)
      reloadWallet().catch(consoleError)
      return updated
    },
    [reloadWallet, savePosition, service],
  )

  const settlePosition = useCallback(
    async (pos: WalletSovereignPosition) => {
      if (!service) throw new Error('Options service is not ready')
      const res = await service.settlePosition(pos)
      if (res.outcome.result === 'settled') {
        savePosition(res.position)
        reloadWallet().catch(consoleError)
      }
      return res
    },
    [reloadWallet, savePosition, service],
  )

  const refundVoidPosition = useCallback(
    async (pos: WalletSovereignPosition) => {
      if (!service) throw new Error('Options service is not ready')
      const res = await service.refundVoidPosition(pos)
      if (res.result === 'settled' || res.result === 'refunded') {
        savePosition(res.position)
        reloadWallet().catch(consoleError)
      }
      return res
    },
    [reloadWallet, savePosition, service],
  )

  const reboardPosition = useCallback(
    async (pos: WalletSovereignPosition) => {
      if (!service) throw new Error('Options service is not ready')
      const res = await service.reboardPosition(pos)
      if (res.result === 'reboarded') {
        void refreshPositions()
      }
      return res
    },
    [refreshPositions, service],
  )

  const forgetPosition = useCallback(
    async (pos: WalletSovereignPosition) => {
      if (!service) throw new Error('Options service is not ready')
      const check = await service.forgetPosition(pos)
      if (!check.allowed) {
        if (check.latest) {
          const applied = service.applyChainUpdate(pos, check.latest)
          if (applied.action === 'update' && applied.changed) savePosition(applied.position)
        }
        return { removed: false }
      }
      dropPosition(pos.rfqId)
      return { removed: true }
    },
    [dropPosition, savePosition, service],
  )

  const activeCount = useMemo(() => positions.filter(isActiveSovereignPosition).length, [positions])

  return {
    config,
    ready: Boolean(service && sovereignAddress && signerPubkey && !addressError),
    sovereignAddress,
    sovereignPkScript,
    signerPubkey,
    addressError,
    spotCents,
    surface,
    surfaceLoading,
    surfaceUnavailable,
    positions,
    activeCount,
    refreshPositions,
    requestQuotes,
    fundQuote,
    cancelPosition,
    settlePosition,
    refundVoidPosition,
    reboardPosition,
    forgetPosition,
  }
}
