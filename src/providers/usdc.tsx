import { ReactNode, createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react'
import {
  readUsdcAddressSnapshot,
  readUsdcBalanceSnapshot,
  saveUsdcAddressSnapshot,
  saveUsdcBalanceSnapshot,
} from '../lib/bootCache'
import { consoleError } from '../lib/logs'
import { hasMnemonic } from '../lib/mnemonic'
import { nclConfig, normalizeSovereignNetwork } from '../lib/borrow/config'
import { loadNclPositions, saveNclPosition, subscribeNclPositions } from '../lib/borrow/storage'
import {
  needsNclReconcile,
  normalizeBorrowPubkey,
  type NclPositionRecord,
  type NclPositionScope,
} from '../lib/borrow/types'
import { fetchUsdcTransfers, readUsdcBalance, type UsdcTransfer } from '../lib/usdc/chain'
import { usdcAvailable } from '../lib/usdc/config'
import { getUsdcSession, onUsdcSession, type UsdcSession } from '../lib/usdc/keys'
import {
  UsdcStoreWiped,
  isCreatingSwap,
  isFunding,
  loadUsdcSwaps,
  satoraWipeCount,
  saveUsdcSwap,
  storedSatoraSwapIds,
  subscribeUsdcSwaps,
  swapPhase,
  type UsdcSwapRecord,
} from '../lib/usdc/swaps'
import { getReceivingAddresses } from '../lib/operator'
import { OperatorContext } from './operator'
import { WalletContext } from './wallet'

const BALANCE_POLL_MS = 30_000
const SWAP_POLL_MS = 10_000
const RECONCILE_RETRY_MS = 60_000
const RECONCILE_DEFER_MS = 2_000
const SWAP_DRIVER_LOCK = 'usdc-swap-driver'

interface UsdcContextProps {
  /** The account exists for this wallet on this deployment. */
  available: boolean
  /** Unlocked: the Arbitrum key is in memory. */
  session: UsdcSession | undefined
  address: string | undefined
  /** Base units; falls back to the last stored snapshot while booting/syncing, undefined when locked or unread. */
  balance: bigint | undefined
  /** Showing the stored snapshot because the live Arbitrum balance read has not landed yet. */
  syncing?: boolean
  transfers: UsdcTransfer[]
  swaps: UsdcSwapRecord[]
  nclPositions?: NclPositionRecord[]
  refresh: () => Promise<void>
  recordSwap: (record: UsdcSwapRecord) => void
  recordNclPosition?: (record: NclPositionRecord) => void
}

export const UsdcContext = createContext<UsdcContextProps>({
  available: false,
  session: undefined,
  address: undefined,
  balance: undefined,
  syncing: false,
  transfers: [],
  swaps: [],
  nclPositions: [],
  refresh: () => Promise.resolve(),
  recordSwap: () => {},
  recordNclPosition: () => {},
})

export const UsdcProvider = ({ children }: { children: ReactNode }) => {
  const { operatorInfo } = useContext(OperatorContext)
  const [session, setSession] = useState<UsdcSession | undefined>(getUsdcSession)
  const [sessionCleared, setSessionCleared] = useState(false)
  const [liveState, setLiveState] = useState<{ address: string; network: string; balance: bigint }>()
  const [transfers, setTransfers] = useState<UsdcTransfer[]>([])
  const [swaps, setSwaps] = useState<UsdcSwapRecord[]>(loadUsdcSwaps)
  const [nclPositions, setNclPositions] = useState<NclPositionRecord[]>([])
  const advancing = useRef(false)
  const reconciledFor = useRef<string>()
  const { authState, storedHome, svcWallet, wallet } = useContext(WalletContext)

  const borrowNetwork = normalizeSovereignNetwork(operatorInfo.network)
  const borrowWalletPubkey = normalizeBorrowPubkey(wallet.pubkey)
  const borrowScope = useMemo<NclPositionScope | undefined>(
    () =>
      borrowNetwork && borrowWalletPubkey ? { network: borrowNetwork, walletPubkey: borrowWalletPubkey } : undefined,
    [borrowNetwork, borrowWalletPubkey],
  )
  const borrowScopeRef = useRef<NclPositionScope | undefined>(borrowScope)
  borrowScopeRef.current = borrowScope
  const loadScopedNclPositions = useCallback(
    () => (borrowScopeRef.current ? loadNclPositions(borrowScopeRef.current) : []),
    [],
  )

  const available = usdcAvailable(operatorInfo.network, hasMnemonic() || Boolean(wallet.passkeyPrf))
  const liveAddress = available ? session?.address : undefined
  const arkServerUrl = operatorInfo.url
  const authStateRef = useRef(authState)
  authStateRef.current = authState

  useEffect(
    () =>
      onUsdcSession((next) => {
        setSessionCleared(!next)
        setSession(next)
      }),
    [],
  )

  useEffect(() => {
    if (!session) {
      // locked or reset: nothing of the Arbitrum account stays on screen, and a reset
      // has not emptied storage yet when this runs, so storage is not re-read
      setLiveState(undefined)
      setTransfers([])
      setSwaps([])
      reconciledFor.current = undefined
      return
    }
    setSwaps(loadUsdcSwaps())
  }, [session])

  // Borrow dollars (NCL) positions run on both mainnet (USD/Satora or BTC) and Mutinynet
  // (Arkade USD asset or BTC, where no Arbitrum session exists). Scoped to (network, walletPubkey);
  // hidden while locked.
  useEffect(() => {
    if (authState === 'locked' || !borrowScope) {
      setNclPositions([])
      return
    }
    setNclPositions(loadNclPositions(borrowScope))
  }, [authState, session, borrowScope])

  // Persist the public USD deposit address once unlocked so USD Receive opens immediately during boot sync.
  useEffect(() => {
    if (!liveAddress || !available || !wallet.pubkey || !operatorInfo.network) return
    saveUsdcAddressSnapshot({
      pubkey: wallet.pubkey,
      network: operatorInfo.network,
      address: liveAddress,
      savedAt: Date.now(),
    })
  }, [liveAddress, available, wallet.pubkey, operatorInfo.network])

  // pick up swap and borrow-loan writes/removals from both this tab and other tabs
  useEffect(() => {
    const unsubSwaps = subscribeUsdcSwaps(() => {
      if (getUsdcSession()) setSwaps(loadUsdcSwaps())
    })
    const unsubNcl = subscribeNclPositions(() => {
      if (authStateRef.current !== 'locked') setNclPositions(loadScopedNclPositions())
    })
    return () => {
      unsubSwaps()
      unsubNcl()
    }
  }, [loadScopedNclPositions])

  const refresh = useCallback(async () => {
    if (!liveAddress) return
    const network = operatorInfo.network
    const generation = satoraWipeCount()
    const [balanceResult, transfersResult] = await Promise.allSettled([
      readUsdcBalance(liveAddress),
      fetchUsdcTransfers(liveAddress),
    ])
    // Locked, reset, or switched wallet while the fetch was in flight.
    if (satoraWipeCount() !== generation || getUsdcSession()?.address !== liveAddress) return
    if (balanceResult.status === 'fulfilled')
      setLiveState({ address: liveAddress, network, balance: balanceResult.value })
    else consoleError(balanceResult.reason, 'failed to read USDC balance')
    if (transfersResult.status === 'fulfilled') setTransfers(transfersResult.value)
  }, [liveAddress, operatorInfo.network])

  // Persist the live balance for the next visit, matching HomeSnapshot's pubkey+network scoping.
  useEffect(() => {
    if (!liveState || !available || !wallet.pubkey || !operatorInfo.network) return
    if (liveState.address !== liveAddress || liveState.network !== operatorInfo.network) return
    saveUsdcBalanceSnapshot({
      pubkey: wallet.pubkey,
      network: operatorInfo.network,
      balance: liveState.balance,
      savedAt: Date.now(),
    })
  }, [liveState, available, wallet.pubkey, operatorInfo.network, liveAddress])

  const liveBalance =
    liveState && liveAddress && liveState.address === liveAddress && liveState.network === operatorInfo.network
      ? liveState.balance
      : undefined
  // Show the stored USDC balance and deposit address alongside stored Home (before unlock on a
  // passwordless wallet) or after unlock while the first live Arbitrum RPC read is in flight.
  // Never show while locked or right after an explicit lock/reset.
  const canShowCached =
    available && authState !== 'locked' && !sessionCleared && (Boolean(session) || Boolean(storedHome))
  const cachedAddress =
    liveAddress === undefined && canShowCached
      ? readUsdcAddressSnapshot(wallet.pubkey, operatorInfo.network)?.address
      : undefined
  const address = liveAddress ?? cachedAddress
  const cachedBalance =
    liveBalance === undefined && canShowCached
      ? readUsdcBalanceSnapshot(wallet.pubkey, operatorInfo.network)?.balance
      : undefined
  const balance = liveBalance !== undefined ? liveBalance : cachedBalance
  const syncing = liveBalance === undefined && cachedBalance !== undefined

  useEffect(() => {
    if (!liveAddress) return
    const refreshIfVisible = () => {
      if (typeof document === 'undefined' || document.visibilityState !== 'hidden') {
        void refresh()
      }
    }
    refreshIfVisible()
    const id = setInterval(refreshIfVisible, BALANCE_POLL_MS)
    const onVisibilityChange = () => {
      if (document.visibilityState === 'visible') void refresh()
    }
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', onVisibilityChange)
    }
    return () => {
      clearInterval(id)
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', onVisibilityChange)
      }
    }
  }, [liveAddress, refresh])

  const recordSwap = useCallback((record: UsdcSwapRecord) => {
    setSwaps(saveUsdcSwap(record))
  }, [])

  const recordNclPosition = useCallback(
    (record: NclPositionRecord) => {
      saveNclPosition(record)
      setNclPositions(loadScopedNclPositions())
    },
    [loadScopedNclPositions],
  )

  // Serializes swap-driving and unlock reconcile across tabs (Web Locks) and
  // within this tab (`advancing`), so reconcile never overlaps with an active
  // advance pass.
  const runExclusive = useCallback(async (mode: 'wait' | 'skip', task: () => Promise<void>): Promise<boolean> => {
    const runInTab = async (): Promise<boolean> => {
      if (advancing.current) return false
      advancing.current = true
      try {
        await task()
        return true
      } finally {
        advancing.current = false
      }
    }
    if (typeof navigator !== 'undefined' && navigator.locks) {
      if (mode === 'skip') {
        let ran = false
        await navigator.locks.request(SWAP_DRIVER_LOCK, { ifAvailable: true }, async (lock) => {
          if (lock) ran = await runInTab()
        })
        return ran
      }
      return navigator.locks.request(SWAP_DRIVER_LOCK, () => runInTab())
    }
    return runInTab()
  }, [])

  // Once per unlock, whether or not anything is pending here: adopt swaps
  // Satora's own store knows and this index does not (a continuation created
  // right before a crash, an index lost to storage eviction). Satora's store
  // is read natively first, so the chunk only loads when there is a gap.
  useEffect(() => {
    if (!session || !available || !arkServerUrl || !svcWallet) return
    if (reconciledFor.current === session.address) return
    let cancelled = false
    const generation = satoraWipeCount()
    const live = () => !cancelled && satoraWipeCount() === generation && getUsdcSession()?.address === session.address
    const reconcile = async (): Promise<'done' | 'defer'> => {
      const ids = await storedSatoraSwapIds()
      if (!live()) return 'done'
      const known = new Set(loadUsdcSwaps().map((record) => record.id))
      if (ids === undefined || ids.some((id) => !known.has(id))) {
        if (isCreatingSwap()) return 'defer'
        let deferred = false
        const ran = await runExclusive('wait', async () => {
          if (!live()) return
          if (isCreatingSwap()) {
            deferred = true
            return
          }
          const currentKnown = new Set(loadUsdcSwaps().map((record) => record.id))
          if (ids !== undefined && !ids.some((id) => !currentKnown.has(id))) return
          const { satoraClient, reconcileStoredSwaps } = await import('../lib/usdc/satora')
          if (!live()) return
          const client = await satoraClient(session, arkServerUrl)
          const { offchainAddr } = await getReceivingAddresses(svcWallet)
          const adopted = await reconcileStoredSwaps(client, loadUsdcSwaps(), offchainAddr)
          if (!live()) return
          if (isCreatingSwap()) {
            deferred = true
            return
          }
          // Only adopt ids still missing from the index: never overwrite a
          // swap created or advanced while listAllSwaps was in flight.
          const latestKnown = new Set(loadUsdcSwaps().map((record) => record.id))
          let added = 0
          for (const record of adopted) {
            if (latestKnown.has(record.id)) continue
            saveUsdcSwap(record)
            added += 1
          }
          if (added > 0) setSwaps(loadUsdcSwaps())
        })
        if (!ran || deferred) return 'defer'
      }
      if (live()) reconciledFor.current = session.address
      return 'done'
    }
    let retry: number | undefined
    const attempt = () =>
      reconcile()
        .then((outcome) => {
          if (outcome === 'defer' && live()) retry = window.setTimeout(attempt, RECONCILE_DEFER_MS)
        })
        .catch((err) => {
          consoleError(err, 'failed to reconcile USDC swaps')
          if (live()) retry = window.setTimeout(attempt, RECONCILE_RETRY_MS)
        })
    void attempt()
    return () => {
      cancelled = true
      window.clearTimeout(retry)
    }
  }, [session, available, arkServerUrl, svcWallet, runExclusive])

  // Drives every unfinished swap to its end, across reloads: claims once
  // Satora has locked its side, refunds when a swap can no longer complete,
  // and continues a refunded swap on to Arkade.
  const hasPending = swaps.some((record) => swapPhase(record) === 'pending')
  useEffect(() => {
    if (!session || !available || !hasPending || !arkServerUrl || !svcWallet) return
    let cancelled = false
    const drive = async () => {
      // A reset empties storage while a pass may still be awaiting Satora:
      // nothing this pass holds may be written back after it, so the count is
      // taken before the first await. A lock is different, the storage stays
      // and so do the writes.
      const generation = satoraWipeCount()
      const { satoraClient, advanceUsdcSwap } = await import('../lib/usdc/satora')
      // Do not rebuild a client (which holds the root xprv) after a lock or reset.
      if (cancelled || satoraWipeCount() !== generation || !getUsdcSession()) return
      const client = await satoraClient(session, arkServerUrl)
      const { offchainAddr } = await getReceivingAddresses(svcWallet)
      const assertLive = () => {
        if (satoraWipeCount() !== generation) throw new UsdcStoreWiped()
      }
      const write = (record: UsdcSwapRecord) => {
        assertLive()
        saveUsdcSwap(record)
      }
      const pending = loadUsdcSwaps().filter((candidate) => swapPhase(candidate) === 'pending')
      for (const record of pending) {
        if (cancelled || satoraWipeCount() !== generation) return
        // its funding call is still out: acting on this snapshot could undo it
        if (isFunding(record.id)) continue
        try {
          const { record: next, continued } = await advanceUsdcSwap(client, record, {
            persist: write,
            arkAddress: offchainAddr,
            evmAddress: session.address,
            assertLive,
          })
          write(next)
          if (continued) write(continued)
        } catch (err) {
          if (err instanceof UsdcStoreWiped || satoraWipeCount() !== generation) return
          consoleError(err, `failed to advance USDC swap ${record.id}`)
          // onto the stored record, not this pass's snapshot of it
          const latest = loadUsdcSwaps().find((candidate) => candidate.id === record.id) ?? record
          saveUsdcSwap({ ...latest, error: err instanceof Error ? err.message : String(err), updatedAt: Date.now() })
        }
      }
    }
    const tick = async () => {
      try {
        // one tab drives at a time; the others pick the result up from storage
        const ran = await runExclusive('skip', drive)
        if (ran && !cancelled && getUsdcSession()) {
          setSwaps(loadUsdcSwaps())
          void refresh()
        }
      } catch (err) {
        consoleError(err, 'failed to drive USDC swaps')
      }
    }
    void tick()
    const id = setInterval(() => void tick(), SWAP_POLL_MS)
    return () => {
      cancelled = true
      clearInterval(id)
    }
  }, [session, available, hasPending, arkServerUrl, svcWallet, refresh, runExclusive])

  // Reconciles any interrupted NCL borrow positions across reloads/crashes:
  // marks filled vaults + linked Satora swaps funded, or settles interrupted open/exit intents.
  const hasPendingNcl = nclPositions.some(needsNclReconcile)
  useEffect(() => {
    if (!borrowNetwork || !borrowScope) return
    const emulatorUrl = nclConfig(borrowNetwork).emulatorUrl
    if (!hasPendingNcl || !arkServerUrl || !emulatorUrl || authState === 'locked') return
    let cancelled = false
    const reconcilePositions = async () => {
      const generation = satoraWipeCount()
      const { reconcileLiveNclPosition } = await import('../lib/borrow/live')
      if (cancelled || satoraWipeCount() !== generation) return
      const pendingNcl = loadNclPositions(borrowScope).filter(needsNclReconcile)
      for (const pos of pendingNcl) {
        if (cancelled || satoraWipeCount() !== generation) return
        if (pos.swapId && isFunding(pos.swapId)) continue
        try {
          await reconcileLiveNclPosition({
            position: pos,
            arkServerUrl,
            markSwapFunded: (swapId, fillTxid) => {
              const existing = loadUsdcSwaps().find((s) => s.id === swapId)
              if (!existing || existing.funded) return
              const updated = saveUsdcSwap({
                ...existing,
                funded: true,
                arkadeTxid: fillTxid,
                updatedAt: Date.now(),
              })
              if (satoraWipeCount() === generation) setSwaps(updated)
            },
            onRecord: () => {
              if (satoraWipeCount() === generation) setNclPositions(loadScopedNclPositions())
            },
          })
        } catch (err) {
          consoleError(err, `failed to reconcile NCL loan ${pos.id}`)
        }
      }
    }
    const tick = async () => {
      try {
        const ran = await runExclusive('skip', reconcilePositions)
        if (ran && !cancelled) {
          setNclPositions(loadScopedNclPositions())
          if (getUsdcSession()) setSwaps(loadUsdcSwaps())
        }
      } catch (err) {
        consoleError(err, 'failed to drive borrow loan reconciliation')
      }
    }
    void tick()
    const id = setInterval(() => void tick(), SWAP_POLL_MS)
    return () => {
      cancelled = true
      clearInterval(id)
    }
  }, [hasPendingNcl, arkServerUrl, borrowNetwork, borrowScope, authState, runExclusive, loadScopedNclPositions])

  const value = useMemo(
    () => ({
      available,
      session: available ? session : undefined,
      address,
      balance,
      syncing,
      transfers,
      swaps,
      nclPositions,
      refresh,
      recordSwap,
      recordNclPosition,
    }),
    [
      available,
      session,
      address,
      balance,
      syncing,
      transfers,
      swaps,
      nclPositions,
      refresh,
      recordSwap,
      recordNclPosition,
    ],
  )

  return <UsdcContext.Provider value={value}>{children}</UsdcContext.Provider>
}
