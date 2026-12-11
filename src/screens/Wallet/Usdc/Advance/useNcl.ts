import { bytesToHex } from '@noble/hashes/utils.js'
import { useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react'
import { toast } from '../../../../components/Toast'
import { getReceivingAddresses } from '../../../../lib/asp'
import { consoleError } from '../../../../lib/logs'
import { Currencies } from '../../../../lib/types'
import { arkAddressToPkScriptHex } from '../../../../lib/usdc/collateralAdvanceLive'
import { nclConfig, normalizeSovereignNetwork } from '../../../../lib/usdc/config'
import {
  NCL_MIN_OPENING_LTV,
  type BoundNclSeriesClient,
  type NclPositionRecord,
  type VerifiedNclExitQuote,
  type VerifiedNclOpenQuote,
} from '../../../../lib/usdc/ncl'
import {
  auditNclSeriesLive,
  cancelNclIntentAfterDeadline,
  executeNclExit,
  executeNclOpen,
  fetchNclSeriesCatalog,
  redeemNclLongAtMaturity,
  requestBestNclExitQuote,
  requestBestNclOpenPreview,
  requestBestNclOpenQuote,
  scanUserNclLongBalances,
  type NclCatalogEntry,
  type NclPreviewQuoteSummary,
} from '../../../../lib/usdc/nclLive'
import { AspContext } from '../../../../providers/asp'
import { FiatContext } from '../../../../providers/fiat'
import { UsdcContext } from '../../../../providers/usdc'
import { WalletContext } from '../../../../providers/wallet'

/** Maximum allowed firm collateral drift above the user's previewed collateral (100 bps = +1%). */
const MAX_FIRM_COLLATERAL_DRIFT_BPS = BigInt(100)

export interface PendingNclFirmOpen {
  series: BoundNclSeriesClient
  quote: VerifiedNclOpenQuote
  quotedAt: number
}

export function useNcl(onOpened?: (id: string) => void) {
  const { aspInfo } = useContext(AspContext)
  const { toFiatAmount } = useContext(FiatContext)
  const { svcWallet } = useContext(WalletContext)
  const { nclPositions = [], recordNclPosition } = useContext(UsdcContext)

  const network = normalizeSovereignNetwork(aspInfo.network)
  const cfg = useMemo(() => nclConfig(network), [network])
  const serverKeyHex = aspInfo.signerPubkey?.trim().toLowerCase() ?? ''
  const pinnedEmulatorKeyHex = cfg.emulatorPubkey ?? ''
  const walletSpotUsd = toFiatAmount(100_000_000, Currencies.USD)
  const walletSpotCents = Number.isFinite(walletSpotUsd) && walletSpotUsd > 0 ? Math.round(walletSpotUsd * 100) : 0

  const [entries, setEntries] = useState<NclCatalogEntry[]>([])
  const [selectedSeriesId, setSelectedSeriesId] = useState<string>('')
  const [amountInput, setAmountInput] = useState('100')
  const [payoutRail, setPayoutRail] = useState<'btc' | 'usd'>('btc')
  const [preview, setPreview] = useState<NclPreviewQuoteSummary | null>(null)
  const [previewCount, setPreviewCount] = useState(0)
  const [previewLoading, setPreviewLoading] = useState(false)
  const [previewError, setPreviewError] = useState('')
  const [firmOpen, setFirmOpen] = useState<PendingNclFirmOpen | null>(null)
  const [firmLoading, setFirmLoading] = useState(false)
  const [busy, setBusy] = useState(false)
  const [actionError, setActionError] = useState('')
  const [longBalances, setLongBalances] = useState<Map<string, bigint>>(() => new Map())
  const [exitQuote, setExitQuote] = useState<VerifiedNclExitQuote | null>(null)
  const [exitQuotingId, setExitQuotingId] = useState<string | null>(null)
  const previewSeq = useRef(0)
  const confirmingRef = useRef(false)

  const enabled = Boolean(network && serverKeyHex && pinnedEmulatorKeyHex && cfg.deskUrls.length > 0)

  const refreshCatalog = useCallback(async () => {
    if (!enabled || !network) {
      setEntries([])
      return
    }
    try {
      const { entries: next } = await fetchNclSeriesCatalog({
        deskUrls: cfg.deskUrls,
        pins: {
          network,
          serverKeyHex,
          pinnedEmulatorKeyHex,
          ...(cfg.pinnedOracles ? { pinnedOracles: cfg.pinnedOracles } : {}),
          ...(cfg.pinnedBackups ? { pinnedBackups: cfg.pinnedBackups } : {}),
        },
        pinnedUsdAssetId: cfg.pinnedUsdAssetId,
        pinnedUsdDecimals: cfg.pinnedUsdDecimals,
      })
      setEntries(next)
      if (next.length > 0) {
        setSelectedSeriesId((prev) => (next.some((e) => e.series.seriesId === prev) ? prev : next[0]!.series.seriesId))
      }
      if (svcWallet && aspInfo.url && next.length > 0) {
        const { offchainAddr } = await getReceivingAddresses(svcWallet)
        if (offchainAddr) {
          const userPkScriptHex = arkAddressToPkScriptHex(offchainAddr)
          const scanned = await scanUserNclLongBalances({
            arkServerUrl: aspInfo.url,
            userPkScriptHex,
            catalog: next,
          })
          setLongBalances(scanned)
        }
      }
    } catch (err) {
      consoleError(err, 'failed to load NCL series catalog')
    }
  }, [
    enabled,
    network,
    cfg.deskUrls,
    cfg.pinnedOracles,
    cfg.pinnedBackups,
    cfg.pinnedUsdAssetId,
    cfg.pinnedUsdDecimals,
    serverKeyHex,
    pinnedEmulatorKeyHex,
    svcWallet,
    aspInfo.url,
  ])

  useEffect(() => {
    void refreshCatalog()
  }, [refreshCatalog])

  const selectedEntry = useMemo(
    () => entries.find((e) => e.series.seriesId === selectedSeriesId) ?? entries[0] ?? null,
    [entries, selectedSeriesId],
  )

  const parsedLoanCents = useMemo(() => {
    const clean = amountInput.trim().replace(/[$,\s]/g, '')
    if (!/^\d+(\.\d{0,2})?$/.test(clean)) return null
    const val = Math.round(Number(clean) * 100)
    return Number.isSafeInteger(val) && val > 0 ? BigInt(val) : null
  }, [amountInput])

  // Clear pending firm review whenever the user edits inputs.
  useEffect(() => {
    setFirmOpen(null)
  }, [selectedSeriesId, amountInput, payoutRail])

  // Keep rail compatible with wallet-pinned USD asset on selected series desks.
  useEffect(() => {
    if (selectedEntry && payoutRail === 'usd' && !selectedEntry.usdAssetId) {
      setPayoutRail('btc')
    }
  }, [selectedEntry, payoutRail])

  // Debounced multi-MM preview quote across all competing desks for the chosen series.
  useEffect(() => {
    if (!selectedEntry || !parsedLoanCents) {
      setPreview(null)
      setPreviewCount(0)
      setPreviewError('')
      return
    }
    const seq = ++previewSeq.current
    const timer = setTimeout(() => {
      setPreviewLoading(true)
      setPreviewError('')
      void requestBestNclOpenPreview({
        deskUrls: selectedEntry.deskUrls,
        seriesId: selectedEntry.series.seriesId,
        loanAmountCents: parsedLoanCents,
        payoutRail,
      })
        .then((res) => {
          if (seq !== previewSeq.current) return
          setPreview(res.best)
          setPreviewCount(res.all.length)
          if (!res.best) {
            setPreviewError(res.errors[0]?.error ?? 'No market maker quote available for this amount')
          }
        })
        .catch((err) => {
          if (seq !== previewSeq.current) return
          setPreview(null)
          setPreviewError(err instanceof Error ? err.message : 'Preview quote failed')
        })
        .finally(() => {
          if (seq === previewSeq.current) setPreviewLoading(false)
        })
    }, 250)
    return () => clearTimeout(timer)
  }, [selectedEntry, parsedLoanCents, payoutRail])

  /**
   * Step 1 of 2: audit series live on indexer, fetch & cryptographically verify the best firm quote
   * against caller payout script, preview collateral cap (+1%), wallet-verified spot / pinned USD asset,
   * and hold it for explicit user confirmation (never sends funds here).
   */
  const prepareFirmOpen = useCallback(async () => {
    if (
      !selectedEntry ||
      !parsedLoanCents ||
      !preview ||
      !svcWallet ||
      !aspInfo.url ||
      !network ||
      firmLoading ||
      busy
    ) {
      return
    }
    setFirmLoading(true)
    setActionError('')
    try {
      if (payoutRail === 'btc' && !(walletSpotCents > 0)) {
        throw new Error('Wallet BTC/USD spot price is unavailable; cannot verify payout value')
      }
      if (payoutRail === 'usd' && (!cfg.pinnedUsdAssetId || !selectedEntry.usdAssetId)) {
        throw new Error('Pinned USD asset is not configured for Rail B payouts')
      }
      const audit = await auditNclSeriesLive({ arkServerUrl: aspInfo.url, series: selectedEntry.series })
      if (!audit.ok) {
        throw new Error(`Series audit failed: ${audit.errors[0] ?? 'unverified control lanes'}`)
      }
      const { offchainAddr } = await getReceivingAddresses(svcWallet)
      if (!offchainAddr) throw new Error('Arkade address unavailable')
      const userPkHex = bytesToHex(await svcWallet.identity.xOnlyPublicKey()).toLowerCase()
      const userPkScriptHex = arkAddressToPkScriptHex(offchainAddr)
      const userPayoutKeyHex = userPkScriptHex.slice(4)

      // Cap firm collateral strictly at +1% above the previewed collateral the user reviewed (Case C).
      const maxCollateralSats =
        (preview.btcNotionalSats * (BigInt(10_000) + MAX_FIRM_COLLATERAL_DRIFT_BPS) + BigInt(9_999)) / BigInt(10_000)

      const now = Math.floor(Date.now() / 1000)
      const { best, errors } = await requestBestNclOpenQuote({
        deskUrls: selectedEntry.deskUrls,
        series: selectedEntry.series,
        loanAmountCents: parsedLoanCents,
        payoutRail,
        userPkHex,
        userPayoutKeyHex,
        payoutPkScriptHex: userPkScriptHex, // Always pin caller-chosen script (Case A)!
        maxCollateralSats,
        ...(walletSpotCents > 0 ? { walletSpotCents, minOpeningLtv: NCL_MIN_OPENING_LTV } : {}),
        ...(payoutRail === 'usd'
          ? { expectedUsdAssetId: cfg.pinnedUsdAssetId!, expectedUsdDecimals: cfg.pinnedUsdDecimals }
          : {}),
        serverKeyHex,
        pinnedEmulatorKeyHex,
        nowSec: now,
      })
      if (!best) throw new Error(errors[0]?.error ?? 'No verified market maker quote available')
      setFirmOpen({ series: selectedEntry.series, quote: best, quotedAt: now })
    } catch (err) {
      setFirmOpen(null)
      setActionError(err instanceof Error ? err.message : 'Failed to prepare firm quote')
    } finally {
      setFirmLoading(false)
    }
  }, [
    selectedEntry,
    parsedLoanCents,
    preview,
    svcWallet,
    aspInfo.url,
    network,
    firmLoading,
    busy,
    payoutRail,
    walletSpotCents,
    cfg.pinnedUsdAssetId,
    cfg.pinnedUsdDecimals,
    serverKeyHex,
    pinnedEmulatorKeyHex,
  ])

  /** Step 2 of 2: fund the user-confirmed, locally verified firm quote. */
  const confirmFirmOpen = useCallback(async (): Promise<boolean> => {
    if (!firmOpen || !svcWallet || busy || confirmingRef.current) return false
    const now = Math.floor(Date.now() / 1000)
    if (now >= firmOpen.quote.deadline) {
      setActionError('Firm quote expired before confirmation. Request a fresh firm quote.')
      setFirmOpen(null)
      return false
    }
    confirmingRef.current = true
    setBusy(true)
    setActionError('')
    try {
      const finalRecord = await executeNclOpen({
        wallet: svcWallet,
        series: firmOpen.series,
        quote: firmOpen.quote,
        onRecord: (rec) => recordNclPosition?.(rec),
      })
      setFirmOpen(null)
      if (finalRecord.status === 'open') {
        toast.success(`Loan opened on ${firmOpen.series.symbol}`)
        void refreshCatalog()
        onOpened?.(finalRecord.id)
      } else {
        setActionError(finalRecord.error ?? 'Loan did not fill before deadline')
        onOpened?.(finalRecord.id)
      }
      return true
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Failed to open tokenized loan')
      return false
    } finally {
      confirmingRef.current = false
      setBusy(false)
    }
  }, [firmOpen, svcWallet, busy, recordNclPosition, refreshCatalog, onOpened])

  const requestEarlyExit = useCallback(
    async (pos: NclPositionRecord, mode: 'cashless' | 'usd_repay') => {
      if (!svcWallet || !network) return
      const entry = entries.find((e) => e.series.seriesId === pos.seriesId)
      const deskUrls = entry?.deskUrls.length ? entry.deskUrls : [pos.deskUrl]
      setExitQuotingId(pos.id)
      setActionError('')
      try {
        const series =
          entry?.series ??
          (await fetchNclSeriesCatalog({
            deskUrls,
            pins: {
              network,
              serverKeyHex,
              pinnedEmulatorKeyHex,
              ...(cfg.pinnedOracles ? { pinnedOracles: cfg.pinnedOracles } : {}),
              ...(cfg.pinnedBackups ? { pinnedBackups: cfg.pinnedBackups } : {}),
            },
            pinnedUsdAssetId: cfg.pinnedUsdAssetId,
            pinnedUsdDecimals: cfg.pinnedUsdDecimals,
            includeExpired: true,
          }).then((r) => r.entries.find((e) => e.series.seriesId === pos.seriesId)?.series))
        if (!series) throw new Error('Series metadata unavailable for early exit')

        const qty = longBalances.get(pos.seriesId) ?? BigInt(pos.btcNotionalSats)
        const { best, errors } = await requestBestNclExitQuote({
          deskUrls,
          series,
          mode,
          btcNotionalSats: qty,
          userPkHex: pos.userPkHex,
          userPayoutKeyHex: pos.userPayoutKeyHex,
          serverKeyHex,
          pinnedEmulatorKeyHex,
        })
        if (!best) throw new Error(errors[0]?.error ?? 'No verified exit quote available')
        setExitQuote(best)
      } catch (err) {
        setActionError(err instanceof Error ? err.message : 'Early exit quote failed')
      } finally {
        setExitQuotingId(null)
      }
    },
    [
      svcWallet,
      network,
      entries,
      serverKeyHex,
      pinnedEmulatorKeyHex,
      cfg.pinnedOracles,
      cfg.pinnedBackups,
      cfg.pinnedUsdAssetId,
      cfg.pinnedUsdDecimals,
      longBalances,
    ],
  )

  const confirmEarlyExit = useCallback(
    async (pos: NclPositionRecord) => {
      if (!svcWallet || !exitQuote || busy || confirmingRef.current) return
      if (Math.floor(Date.now() / 1000) >= exitQuote.deadline) {
        setActionError('Exit quote expired. Request a fresh exit quote.')
        setExitQuote(null)
        return
      }
      confirmingRef.current = true
      setBusy(true)
      setActionError('')
      try {
        const updated = await executeNclExit({
          wallet: svcWallet,
          position: pos,
          quote: exitQuote,
          onRecord: (rec) => recordNclPosition?.(rec),
        })
        setExitQuote(null)
        if (updated.status === 'exited') {
          toast.success('Early exit settled')
          void refreshCatalog()
        } else {
          setActionError(updated.error ?? 'Early exit did not fill before deadline')
        }
      } catch (err) {
        setActionError(err instanceof Error ? err.message : 'Early exit failed')
      } finally {
        confirmingRef.current = false
        setBusy(false)
      }
    },
    [svcWallet, exitQuote, busy, recordNclPosition, refreshCatalog],
  )

  const redeemAtMaturity = useCallback(
    async (pos: NclPositionRecord) => {
      if (!svcWallet || !aspInfo.url || !cfg.emulatorUrl || busy) return
      setBusy(true)
      setActionError('')
      try {
        const res = await redeemNclLongAtMaturity({
          arkServerUrl: aspInfo.url,
          emulatorUrl: cfg.emulatorUrl,
          svcWallet,
          position: pos,
          oracleUrls: cfg.oracleUrls,
        })
        recordNclPosition?.({
          ...pos,
          status: 'redeemed',
          redeemTxid: res.txid,
          redeemPayoutSats: res.payoutSats.toString(),
          error: undefined,
          updatedAt: Math.floor(Date.now() / 1000),
        })
        toast.success('Matured tokens redeemed')
        void refreshCatalog()
      } catch (err) {
        setActionError(err instanceof Error ? err.message : 'Maturity redemption failed')
      } finally {
        setBusy(false)
      }
    },
    [svcWallet, aspInfo.url, cfg.emulatorUrl, cfg.oracleUrls, busy, recordNclPosition, refreshCatalog],
  )

  const cancelExpiredIntent = useCallback(
    async (pos: NclPositionRecord, target: 'open' | 'exit') => {
      if (!aspInfo.url || !cfg.emulatorUrl || busy) return
      setBusy(true)
      setActionError('')
      try {
        const cancelTxid = await cancelNclIntentAfterDeadline({
          arkServerUrl: aspInfo.url,
          emulatorUrl: cfg.emulatorUrl,
          position: pos,
          target,
        })
        recordNclPosition?.({
          ...pos,
          status: target === 'open' ? 'cancelled' : 'open',
          cancelTxid,
          error: undefined,
          updatedAt: Math.floor(Date.now() / 1000),
        })
        toast.success(target === 'open' ? 'Locked Bitcoin refunded' : 'Tokens returned from exit intent')
        void refreshCatalog()
      } catch (err) {
        setActionError(err instanceof Error ? err.message : 'Cancel failed')
      } finally {
        setBusy(false)
      }
    },
    [aspInfo.url, cfg.emulatorUrl, busy, recordNclPosition, refreshCatalog],
  )

  return {
    enabled,
    walletSpotCents,
    entries,
    selectedEntry,
    selectedSeriesId,
    setSelectedSeriesId,
    amountInput,
    setAmountInput,
    payoutRail,
    setPayoutRail,
    preview,
    previewCount,
    previewLoading,
    previewError,
    firmOpen,
    clearFirmOpen: () => setFirmOpen(null),
    firmLoading,
    busy,
    actionError,
    clearError: () => setActionError(''),
    positions: nclPositions,
    longBalances,
    exitQuote,
    clearExitQuote: () => setExitQuote(null),
    exitQuotingId,
    refreshCatalog,
    prepareFirmOpen,
    confirmFirmOpen,
    requestEarlyExit,
    confirmEarlyExit,
    redeemAtMaturity,
    cancelExpiredIntent,
  }
}
