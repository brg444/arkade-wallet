import { ArkAddress, toXOnlySignerHex } from '@arkade-os/sdk'
import type { LivelinePoint } from 'liveline'
import { useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react'
import { OperatorContext } from '../providers/operator'
import { WalletContext } from '../providers/wallet'
import { consoleError } from '../lib/logs'
import { getPredictConfig, VAULT_EXPIRY_LAG, type PredictConfig, type PredictKind } from '../lib/predict/constants'
import { bytesToHex } from '../lib/contracts/bytes'
import {
  createDemoPredictEngine,
  createLivePredictEngine,
  PredictFundingUncertain,
  type PredictEngine,
  type PredictQuote,
} from '../lib/predict/engine'
import { connectPredictClient } from '../lib/predict/lifecycle'
import { fetchPredictMarket, MAX_SAMPLE_AGE_S, type PredictMarketSnapshot } from '../lib/predict/marketFeed'
import { verifyNostrPredictPosition, watchNostrPredictPositions } from '../lib/predict/nostrRfq'
import { payoutMultiplier, predictMultiplier, upcomingWindows } from '../lib/predict/pricing'
import {
  isActivePosition,
  readPredictPositions,
  upsertPredictPosition,
  writePredictPositions,
  type PredictPosition,
} from '../lib/predict/storage'

export interface UsePredictResult {
  config: PredictConfig
  engine: PredictEngine
  holderAddress: string
  holderPubkey: string
  market: PredictMarketSnapshot | null
  chartPoints: LivelinePoint[]
  windows: number[]
  selectedExpiry: number
  setSelectedExpiry: (expiry: number) => void
  lineCents: number | null
  secondsToClose: number
  higherMultiplier: number | null
  lowerMultiplier: number | null
  positions: PredictPosition[]
  activeCount: number
  savePosition: (pos: PredictPosition) => void
  refreshPositions: () => Promise<void>
  requestQuote: (kind: PredictKind, stakeSats: bigint) => Promise<{ quotes: PredictQuote[]; note: string }>
  fundQuote: (quote: PredictQuote) => Promise<PredictPosition>
  cancelPosition: (pos: PredictPosition) => Promise<PredictPosition>
  settlePosition: (pos: PredictPosition) => Promise<{ position: PredictPosition; result: string }>
  refundVoidPosition: (pos: PredictPosition) => Promise<{ position: PredictPosition; result: string }>
  reboardPosition: (pos: PredictPosition) => Promise<{ result: 'reboarded' | 'missing'; commitmentTxid?: string }>
}

export function usePredict(): UsePredictResult {
  const { operatorInfo } = useContext(OperatorContext)
  const { balance, reloadWallet, svcWallet, txs, wallet } = useContext(WalletContext)

  const config = useMemo(
    () => getPredictConfig(operatorInfo.network, operatorInfo.url || undefined),
    [operatorInfo.network, operatorInfo.url],
  )

  const engine = useMemo(
    () => (config.demoMode ? createDemoPredictEngine(config) : createLivePredictEngine(config, svcWallet)),
    [config, svcWallet],
  )

  const [holderAddress, setHolderAddress] = useState('')
  const [holderPubkey, setHolderPubkey] = useState('')
  const [market, setMarket] = useState<PredictMarketSnapshot | null>(null)
  const [nowSec, setNowSec] = useState(() => Math.floor(Date.now() / 1000))
  const [positions, setPositions] = useState<PredictPosition[]>([])
  const positionsRef = useRef(positions)
  positionsRef.current = positions
  const marketRef = useRef<PredictMarketSnapshot | null>(null)
  marketRef.current = market

  // Resolve wallet Arkade address & x-only signer pubkey.
  useEffect(() => {
    if (!svcWallet) return
    let cancelled = false
    Promise.resolve(svcWallet.getAddress())
      .then((addr) => {
        if (cancelled || !addr) return
        setHolderAddress(addr)
        if (wallet.pubkey) {
          try {
            setHolderPubkey(toXOnlySignerHex(wallet.pubkey))
          } catch {
            setHolderPubkey('')
          }
        }
      })
      .catch(() => undefined)
    return () => {
      cancelled = true
    }
  }, [svcWallet, wallet.pubkey])

  // Load persisted positions for the active wallet & network.
  useEffect(() => {
    const key = holderPubkey || holderAddress
    if (!key) return
    const loaded = readPredictPositions(config.profile.id, key)
    positionsRef.current = loaded
    setPositions(loaded)
  }, [config.profile.id, holderPubkey, holderAddress])

  // Persist positions synchronously to localStorage before React schedules state updates.
  const storageKeyId = holderPubkey || holderAddress
  const savePosition = useCallback(
    (next: PredictPosition) => {
      const updated = upsertPredictPosition(positionsRef.current, next)
      positionsRef.current = updated
      if (storageKeyId) writePredictPositions(config.profile.id, storageKeyId, updated)
      setPositions(updated)
    },
    [config.profile.id, storageKeyId],
  )

  // Replay positions from Nostr (live mode), re-deriving PredictVaultV3 locally and
  // treating events as hints until confirmed by the Arkade indexer.
  useEffect(() => {
    if (config.demoMode || !holderAddress) return
    let holderScript = ''
    try {
      holderScript = bytesToHex(ArkAddress.decode(holderAddress).pkScript)
    } catch {
      return
    }
    let cancelled = false
    let keysPromise: Promise<{ serverKey: Uint8Array; emulatorKey: Uint8Array } | null> | null = null
    const getLocalKeys = () => {
      if (!keysPromise) {
        keysPromise = connectPredictClient(config.profile)
          .then(({ client }) =>
            client.emulatorKey ? { serverKey: client.serverKey, emulatorKey: client.emulatorKey } : null,
          )
          .catch(() => {
            keysPromise = null
            return null
          })
      }
      return keysPromise
    }

    const sub = watchNostrPredictPositions({
      relays: config.relays,
      holderPkScript: holderScript,
      allowedWriters: config.desks.map((d) => d.pubkey),
      holderPubkey: holderPubkey || undefined,
      expectedOraclePubkey: config.oraclePubkey,
      onPosition: (raw) => {
        const existing = positionsRef.current.find(
          (item) => item.id === raw.rfq_id || (raw.vault_address && item.vaultAddress === raw.vault_address),
        )
        if (existing) {
          // Existing local position: never overwrite terms or ratchet phase from Nostr;
          // attach only `fillTxid` when the vault matches so the indexer confirms fill.
          if (existing.vaultAddress && existing.vaultAddress !== raw.vault_address) return
          if (raw.fill_txid && !existing.fillTxid) {
            savePosition({ ...existing, fillTxid: raw.fill_txid })
          }
          return
        }

        void getLocalKeys().then((keys) => {
          if (cancelled || !keys) return
          const verified = verifyNostrPredictPosition(raw, {
            holderAddress,
            profile: config.profile,
            serverKey: keys.serverKey,
            emulatorKey: keys.emulatorKey,
            expectedOraclePubkey: config.oraclePubkey,
            backupPubkey: config.backupPubkey,
          })
          if (!verified) return
          const stake = BigInt(raw.stake)
          const payout = BigInt(raw.collateral)
          savePosition({
            id: raw.rfq_id,
            rfqId: raw.rfq_id,
            network: config.profile.id,
            mode: 'live',
            kind: raw.kind,
            strikeCents: String(raw.strike),
            stakeSats: raw.stake,
            payoutSats: raw.collateral,
            multiplier: payoutMultiplier(stake, payout),
            expiry: raw.expiry,
            deadline: 0,
            exit: raw.exit,
            voidAfter: raw.void_after,
            fallbackDelay: raw.fallback_delay,
            finalExitDelay: raw.final_exit_delay,
            holderAddress,
            holderPubkey: raw.holder_pubkey,
            deskName: config.desks[0]?.name ?? 'COINFLIP',
            deskPkHex: raw.writer_pubkey,
            backupPkHex: raw.backup_pubkey,
            oraclePkHex: raw.oracle_pubkey,
            intentAddress: '',
            vaultAddress: raw.vault_address,
            // Treat Nostr replay as a hint: refreshPositions promotes to filled/settled on ledger evidence.
            phase: 'open',
            refundable: false,
            fillTxid: raw.fill_txid,
            createdAt: Math.max(0, raw.expiry - 300),
          })
        })
      },
    })
    return () => {
      cancelled = true
      sub.close()
    }
  }, [
    config.backupPubkey,
    config.demoMode,
    config.desks,
    config.oraclePubkey,
    config.profile,
    config.relays,
    holderAddress,
    holderPubkey,
    savePosition,
  ])

  // 1-second clock for countdown & window rollover.
  useEffect(() => {
    const id = setInterval(() => setNowSec(Math.floor(Date.now() / 1000)), 1_000)
    return () => clearInterval(id)
  }, [])

  // Poll live DIA / Deribit BTC price feed every 5 seconds; evict stale snapshots when polls fail.
  useEffect(() => {
    let active = true
    const controller = new AbortController()
    const poll = async () => {
      const next = await fetchPredictMarket(
        config.oraclePricesUrl,
        marketRef.current?.samples ?? [],
        controller.signal,
      ).catch(() => null)
      if (!active) return
      if (next) {
        setMarket(next)
        return
      }
      const prev = marketRef.current
      if (prev && Math.floor(Date.now() / 1000) - Math.floor(prev.updatedAt / 1000) > MAX_SAMPLE_AGE_S) {
        setMarket(null)
      }
    }
    void poll()
    const id = setInterval(() => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
      void poll()
    }, 5_000)
    const onVisibilityChange = () => {
      if (document.visibilityState === 'visible') void poll()
    }
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', onVisibilityChange)
    }
    return () => {
      active = false
      controller.abort()
      clearInterval(id)
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', onVisibilityChange)
      }
    }
  }, [config.oraclePricesUrl])

  const windows = useMemo(() => upcomingWindows(nowSec, 3), [nowSec])
  const [selectedExpiry, setSelectedExpiry] = useState<number>(
    () => upcomingWindows(Math.floor(Date.now() / 1000), 1)[0] ?? 0,
  )

  // Auto-advance selectedExpiry when the chosen window drops out of the quotable range.
  useEffect(() => {
    if (windows.length > 0 && !windows.includes(selectedExpiry)) {
      setSelectedExpiry(windows[0]!)
    }
  }, [windows, selectedExpiry])

  const lineCents = market?.priceCents ?? null

  const chartPoints = useMemo<LivelinePoint[]>(
    () => (market?.samples ?? []).map((s) => ({ time: s.time, value: s.priceCents / 100 })),
    [market?.samples],
  )

  const secondsToClose = Math.max(0, selectedExpiry - nowSec)

  const { higherMultiplier, lowerMultiplier } = useMemo(() => {
    if (!market || !lineCents || !selectedExpiry) return { higherMultiplier: null, lowerMultiplier: null }
    const years = Math.max(60, selectedExpiry - nowSec) / (365.25 * 86_400)
    return {
      higherMultiplier: predictMultiplier({
        kind: 2,
        spotCents: market.priceCents,
        lineCents,
        years,
        vol: market.vol,
      }),
      lowerMultiplier: predictMultiplier({
        kind: 3,
        spotCents: market.priceCents,
        lineCents,
        years,
        vol: market.vol,
      }),
    }
  }, [market, lineCents, selectedExpiry, nowSec])

  const refreshingRef = useRef(false)
  const refreshQueuedRef = useRef(false)
  const settledBackfillTriedRef = useRef<Set<string>>(new Set())
  const autoSettleAttemptRef = useRef<Map<string, number>>(new Map())
  const storageKeyRef = useRef('')
  const currentScopeKey = storageKeyId ? `${config.profile.id}:${storageKeyId}` : ''
  storageKeyRef.current = currentScopeKey

  useEffect(() => {
    settledBackfillTriedRef.current = new Set()
    autoSettleAttemptRef.current = new Map()
  }, [currentScopeKey])

  const refreshPositions = useCallback(async () => {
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
        const scopeKey = storageKeyRef.current
        const current = positionsRef.current
        const pending = current.filter((p) => {
          if (p.phase !== 'settled' && p.phase !== 'refunded') return true
          if (p.phase === 'settled' && (p.userPayoutSats === undefined || !p.settleCents)) {
            return !settledBackfillTriedRef.current.has(p.id)
          }
          return false
        })
        if (pending.length > 0) {
          for (const p of pending) {
            if (p.phase === 'settled') settledBackfillTriedRef.current.add(p.id)
          }
          let anyAutoSettled = false
          const updatedList = await Promise.all(
            pending.map(async (p) => {
              const refreshed = await engine.refreshPosition(p, marketRef.current?.priceCents).catch((err) => {
                consoleError(err, 'predict refresh failed')
                return p
              })
              // Auto-settle live vaults past `expiry + 60s` so winning payouts never wait on desk action.
              const now = Math.floor(Date.now() / 1000)
              if (
                !config.demoMode &&
                refreshed.mode === 'live' &&
                refreshed.phase === 'filled' &&
                now >= refreshed.expiry + Number(VAULT_EXPIRY_LAG)
              ) {
                const lastTryMs = autoSettleAttemptRef.current.get(refreshed.id) ?? 0
                if (Date.now() - lastTryMs >= 30_000) {
                  autoSettleAttemptRef.current.set(refreshed.id, Date.now())
                  try {
                    const out = await engine.settlePosition(refreshed, marketRef.current?.priceCents)
                    if (out.result === 'settled') {
                      anyAutoSettled = true
                      return {
                        ...refreshed,
                        phase: 'settled' as const,
                        settleTxid: out.txid || refreshed.settleTxid,
                        settleCents: out.settleCents != null ? out.settleCents.toString() : refreshed.settleCents,
                        userPayoutSats: out.payoutSats != null ? out.payoutSats.toString() : refreshed.userPayoutSats,
                      }
                    }
                  } catch (err) {
                    consoleError(err, 'predict auto-settle failed')
                  }
                }
              }
              return refreshed
            }),
          )
          if (storageKeyRef.current !== scopeKey) break
          let next = positionsRef.current
          for (const item of updatedList) next = upsertPredictPosition(next, item)
          positionsRef.current = next
          if (storageKeyId) writePredictPositions(config.profile.id, storageKeyId, next)
          setPositions(next)
          if (anyAutoSettled) reloadWallet().catch(consoleError)
        }
        if (refreshQueuedRef.current) runAgain = true
      }
    } finally {
      refreshingRef.current = false
      refreshQueuedRef.current = false
    }
  }, [config.demoMode, config.profile.id, engine, reloadWallet, storageKeyId])

  const refreshKey = useMemo(
    () =>
      positions
        .filter(
          (p) =>
            (p.phase !== 'settled' && p.phase !== 'refunded') ||
            (p.phase === 'settled' && (p.userPayoutSats === undefined || !p.settleCents)),
        )
        .map((p) => `${p.id}:${p.phase}`)
        .join(','),
    [positions],
  )

  // Refresh immediately when active/incomplete positions load from storage or Nostr replay.
  useEffect(() => {
    if (!refreshKey) return
    void refreshPositions()
  }, [refreshKey, refreshPositions])

  // Re-check positions as soon as the wallet balance or transaction history updates (e.g. payout landed).
  useEffect(() => {
    if (!refreshKey) return
    void refreshPositions()
  }, [balance, txs.length, refreshKey, refreshPositions])

  // Refresh open/active positions every 6 seconds while visible and when returning to foreground.
  useEffect(() => {
    const id = setInterval(() => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
      void refreshPositions()
    }, 6_000)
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
  }, [refreshPositions])

  const requestQuote = useCallback(
    async (kind: PredictKind, stakeSats: bigint) => {
      if (!holderAddress) throw new Error('Wallet address is not ready yet')
      const snap = marketRef.current
      const liveCents = snap?.priceCents ?? lineCents
      const now = Math.floor(Date.now() / 1000)
      if (!snap || !liveCents || !selectedExpiry || now - Math.floor(snap.updatedAt / 1000) > MAX_SAMPLE_AGE_S) {
        throw new Error('Waiting for a fresh live BTC price')
      }
      return engine.requestQuote({
        kind,
        lineCents: liveCents,
        stakeSats,
        expiry: selectedExpiry,
        holderAddress,
        holderPubkey,
        spotCents: liveCents,
        referenceSpotCents: snap.referenceSpotCents,
        vol: snap.vol,
      })
    },
    [engine, holderAddress, holderPubkey, lineCents, selectedExpiry],
  )

  const fundQuote = useCallback(
    async (quote: PredictQuote) => {
      // Block placing a second bet for the same window while an open position
      // has an unresolved funding outcome.
      const hasUnknownOpen =
        !config.demoMode &&
        positionsRef.current.some((p) => p.mode === 'live' && p.phase === 'open' && p.expiry === quote.expiry)
      if (hasUnknownOpen) {
        throw new Error('A prediction for this window is still verifying — check Positions first')
      }
      try {
        const pos = await engine.fundQuote(quote, holderAddress, holderPubkey, {
          onBeforeSend: savePosition,
        })
        savePosition(pos)
        if (!config.demoMode) reloadWallet().catch(consoleError)
        return pos
      } catch (err) {
        if (err instanceof PredictFundingUncertain) {
          void refreshPositions()
        }
        throw err
      }
    },
    [config.demoMode, engine, holderAddress, holderPubkey, refreshPositions, reloadWallet, savePosition],
  )

  const cancelPosition = useCallback(
    async (pos: PredictPosition) => {
      const latest = positionsRef.current.find((p) => p.id === pos.id)
      if (pos.phase !== 'expired' || (latest && latest.phase !== 'expired')) {
        throw new Error('Only expired predictions can be cancelled')
      }
      const { txid } = await engine.cancelPosition(pos)
      const next: PredictPosition = { ...pos, phase: 'refunded', refundable: false, closeTxid: txid }
      savePosition(next)
      if (!config.demoMode) reloadWallet().catch(consoleError)
      return next
    },
    [config.demoMode, engine, reloadWallet, savePosition],
  )

  const settlePosition = useCallback(
    async (pos: PredictPosition) => {
      const out = await engine.settlePosition(pos, marketRef.current?.priceCents)
      if (out.result === 'settled') {
        const next: PredictPosition = {
          ...pos,
          phase: 'settled',
          settleTxid: out.txid || pos.settleTxid,
          settleCents: out.settleCents != null ? out.settleCents.toString() : pos.settleCents,
          userPayoutSats: out.payoutSats != null ? out.payoutSats.toString() : pos.userPayoutSats,
        }
        savePosition(next)
        if (!config.demoMode) reloadWallet().catch(consoleError)
        return { position: next, result: out.result }
      }
      return { position: pos, result: out.result }
    },
    [config.demoMode, engine, reloadWallet, savePosition],
  )

  const refundVoidPosition = useCallback(
    async (pos: PredictPosition) => {
      const out = await engine.refundVoidPosition(pos)
      if (out.result === 'settled') {
        const next: PredictPosition = {
          ...pos,
          phase: 'settled',
          settleTxid: out.txid || pos.settleTxid,
          settleCents: out.settleCents != null ? out.settleCents.toString() : pos.settleCents,
          userPayoutSats: out.payoutSats != null ? out.payoutSats.toString() : pos.userPayoutSats,
        }
        savePosition(next)
        if (!config.demoMode) reloadWallet().catch(consoleError)
        return { position: next, result: out.result }
      }
      if (out.result === 'refunded') {
        const next: PredictPosition = {
          ...pos,
          phase: 'refunded',
          refundable: false,
          settleTxid: out.txid || pos.settleTxid,
          userPayoutSats: pos.stakeSats,
        }
        savePosition(next)
        if (!config.demoMode) reloadWallet().catch(consoleError)
        return { position: next, result: out.result }
      }
      return { position: pos, result: out.result }
    },
    [config.demoMode, engine, reloadWallet, savePosition],
  )

  const reboardPosition = useCallback((pos: PredictPosition) => engine.reboardPosition(pos), [engine])

  const activeCount = useMemo(() => positions.filter(isActivePosition).length, [positions])

  return {
    config,
    engine,
    holderAddress,
    holderPubkey,
    market,
    chartPoints,
    windows,
    selectedExpiry,
    setSelectedExpiry,
    lineCents,
    secondsToClose,
    higherMultiplier,
    lowerMultiplier,
    positions,
    activeCount,
    savePosition,
    refreshPositions,
    requestQuote,
    fundQuote,
    cancelPosition,
    settlePosition,
    refundVoidPosition,
    reboardPosition,
  }
}
