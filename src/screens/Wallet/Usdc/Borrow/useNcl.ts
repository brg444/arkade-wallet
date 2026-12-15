import { bytesToHex } from '@noble/hashes/utils.js'
import { useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react'
import { toast } from '../../../../components/Toast'
import { getReceivingAddresses } from '../../../../lib/operator'
import { consoleError } from '../../../../lib/logs'
import { Currencies } from '../../../../lib/types'
import { nclAvailable, nclConfig, normalizeSovereignNetwork } from '../../../../lib/borrow/config'
import {
  arkAddressToPkScriptHex,
  auditNclSeriesLive,
  buildDiscoveredNclPosition,
  cancelNclIntentAfterDeadline,
  clearNclExitIntentState,
  executeNclExit,
  executeNclOpen,
  fetchNclSeriesCatalog,
  reconcileLiveNclPosition,
  redeemNclLongAtMaturity,
  requestBestNclExitQuote,
  requestBestNclOpenPreview,
  requestBestNclOpenQuote,
  scanUserNclLongBalances,
  selectWalletFundingCoins,
  type NclCatalogEntry,
  type NclPreviewQuoteSummary,
} from '../../../../lib/borrow/live'
import {
  NCL_MIN_OPENING_LTV,
  NCL_SATORA_MIN_COIN_EXPIRY_MARGIN_S,
  verifyNclSatoraSwapBinding,
  type BoundNclSeriesClient,
  type VerifiedNclExitQuote,
  type VerifiedNclOpenQuote,
} from '../../../../lib/borrow/ncl'
import { loadNclPositions } from '../../../../lib/borrow/storage'
import {
  isNclTerminalStatus,
  normalizeBorrowPubkey,
  toNclPositionBase,
  type NclPositionRecord,
} from '../../../../lib/borrow/types'
import { loadUsdcSwaps, removeUnfundedUsdcSwap, saveUsdcSwap, type UsdcSwapRecord } from '../../../../lib/usdc/swaps'
import { OperatorContext } from '../../../../providers/operator'
import { FiatContext } from '../../../../providers/fiat'
import { UsdcContext } from '../../../../providers/usdc'
import { WalletContext } from '../../../../providers/wallet'

/** Maximum allowed firm collateral drift above the user's previewed collateral (100 bps = +1%). */
const MAX_FIRM_COLLATERAL_DRIFT_BPS = BigInt(100)

export interface PendingNclSatoraSwap {
  record: UsdcSwapRecord
  /** Net USDC expected in the user's USD account, in USD cents (from 6-decimal USDC targetAmount). */
  targetUsdcCents: bigint
}

export interface PendingNclFirmOpen {
  series: BoundNclSeriesClient
  quote: VerifiedNclOpenQuote
  quotedAt: number
  /** Present on Bitcoin mainnet when Rail A BTC routes atomically into a Satora USDC swap. */
  satoraSwap?: PendingNclSatoraSwap
}

export function useNcl(onOpened?: (id: string) => void) {
  const { operatorInfo } = useContext(OperatorContext)
  const { toFiatAmount } = useContext(FiatContext)
  const { svcWallet } = useContext(WalletContext)
  const {
    available: usdcEnabled,
    session: usdcSession,
    nclPositions = [],
    recordNclPosition,
    recordSwap,
  } = useContext(UsdcContext)

  const network = normalizeSovereignNetwork(operatorInfo.network)
  const cfg = useMemo(() => nclConfig(network), [network])
  const serverKeyHex = operatorInfo.signerPubkey?.trim().toLowerCase() ?? ''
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
  const exitQuoteSeq = useRef(0)
  const confirmingRef = useRef(false)
  const pendingSwapIdRef = useRef<string | null>(null)
  const unfundedOpenQuoteRef = useRef<{ deskUrl: string; quoteId: string; seriesId: string } | null>(null)
  const unfundedExitQuoteRef = useRef<{ deskUrl: string; quoteId: string; seriesId: string } | null>(null)

  const enabled = Boolean(network && serverKeyHex && pinnedEmulatorKeyHex && nclAvailable(network, cfg))

  const forgetPendingSwap = useCallback(
    async (swapId: string | null) => {
      if (!swapId || !usdcSession || !operatorInfo.url) return
      try {
        const satoraMod = await import('../../../../lib/usdc/satora')
        const client = await satoraMod.satoraClient(usdcSession, operatorInfo.url)
        await satoraMod.forgetUnfundedSwap(client, swapId)
      } catch {
        // Best-effort cleanup of unfunded Satora swap.
      } finally {
        removeUnfundedUsdcSwap(swapId)
      }
    },
    [usdcSession, operatorInfo.url],
  )

  const clearFirmOpen = useCallback(() => {
    const swapId = pendingSwapIdRef.current
    pendingSwapIdRef.current = null
    setFirmOpen(null)
    if (swapId) void forgetPendingSwap(swapId)
  }, [forgetPendingSwap])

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
      if (svcWallet && operatorInfo.url) {
        const { offchainAddr } = await getReceivingAddresses(svcWallet)
        if (offchainAddr) {
          const userPkScriptHex = arkAddressToPkScriptHex(offchainAddr)
          const userPayoutKeyHex = userPkScriptHex.slice(4)
          const userPkHex = normalizeBorrowPubkey(bytesToHex(await svcWallet.identity.xOnlyPublicKey()))
          let scanCatalog = next
          const knownLongAssets = new Set(next.map((e) => e.series.assetIds.longAssetId.toLowerCase()))
          const walletVtxos = await svcWallet.getVtxos({ withRecoverable: false, withUnrolled: false }).catch(() => [])
          const hasUnmatchedAsset = walletVtxos.some(
            (v) =>
              !v.isSpent &&
              !v.spentBy &&
              !v.isUnrolled &&
              (v.assets ?? []).some(
                (a) =>
                  BigInt(a.amount) > BigInt(0) &&
                  a.assetId.toLowerCase() !== (cfg.pinnedUsdAssetId ?? '') &&
                  !knownLongAssets.has(a.assetId.toLowerCase()),
              ),
          )
          if (hasUnmatchedAsset) {
            const withExpired = await fetchNclSeriesCatalog({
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
              includeExpired: true,
            }).catch(() => ({ entries: next }))
            scanCatalog = withExpired.entries
          }
          const scanned = await scanUserNclLongBalances({
            arkServerUrl: operatorInfo.url,
            userPkScriptHex,
            catalog: scanCatalog,
            wallet: svcWallet,
          })
          setLongBalances(scanned)

          // Seed-only loan recovery: persist any unrecorded live Long token holdings (active or matured)
          // under `discovered:<seriesId>` so loans reappear cleanly after reinstall or seed restore.
          if (userPkHex && scanned.size > 0 && recordNclPosition) {
            const existing = loadNclPositions({ network, walletPubkey: userPkHex })
            const entryBySeries = new Map(scanCatalog.map((e) => [e.series.seriesId, e]))
            const nowSec = Math.floor(Date.now() / 1000)
            for (const [seriesId, balance] of scanned) {
              if (balance <= BigInt(0)) continue
              const hasActiveLocal = existing.some((p) => p.seriesId === seriesId && !isNclTerminalStatus(p.status))
              if (hasActiveLocal) continue
              const entry = entryBySeries.get(seriesId)
              if (!entry) continue
              recordNclPosition(
                buildDiscoveredNclPosition({
                  entry,
                  longBalanceSats: balance,
                  userPkHex,
                  userPayoutKeyHex,
                  nowSec,
                }),
              )
            }
          }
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
    operatorInfo.url,
    recordNclPosition,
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

  // Clear pending firm review whenever the user edits inputs (and forget any unfunded Satora swap).
  useEffect(() => {
    clearFirmOpen()
  }, [selectedSeriesId, amountInput, payoutRail, clearFirmOpen])

  // Keep rail compatible with wallet-pinned USD asset on selected series desks.
  useEffect(() => {
    if (selectedEntry && payoutRail === 'usd' && !selectedEntry.usdAssetId) {
      setPayoutRail('btc')
    }
  }, [selectedEntry, payoutRail])

  // True on Bitcoin mainnet when no native Arkade USD asset is configured and Satora USDC is enabled.
  const satoraActive = Boolean(
    network === 'bitcoin' && usdcEnabled && selectedEntry && !selectedEntry.usdAssetId && payoutRail === 'btc',
  )

  // Debounced multi-MM preview quote across all competing desks for the chosen series.
  // Clear stale preview immediately so a tap during the 250ms debounce can never use an old collateral cap.
  useEffect(() => {
    const seq = ++previewSeq.current
    setPreview(null)
    setPreviewCount(0)
    setPreviewError('')
    if (!selectedEntry || !parsedLoanCents) {
      setPreviewLoading(false)
      return
    }
    setPreviewLoading(true)
    const timer = setTimeout(() => {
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
   * against caller payout script (user Arkade script or verified Satora VHTLC on mainnet),
   * preview collateral cap (+1%), wallet-verified spot / pinned USD asset, and hold it for explicit
   * user confirmation (never sends funds here).
   */
  const prepareFirmOpen = useCallback(async () => {
    if (
      !selectedEntry ||
      !parsedLoanCents ||
      !preview ||
      preview.seriesId !== selectedEntry.series.seriesId ||
      preview.loanAmountCents !== parsedLoanCents ||
      !svcWallet ||
      !operatorInfo.url ||
      !network ||
      firmLoading ||
      busy
    ) {
      return
    }
    clearFirmOpen()
    setFirmLoading(true)
    setActionError('')
    let createdSatoraSwapId: string | null = null
    try {
      if (payoutRail === 'btc' && !(walletSpotCents > 0)) {
        throw new Error('Wallet BTC/USD spot price is unavailable; cannot verify payout value')
      }
      if (payoutRail === 'usd' && (!cfg.pinnedUsdAssetId || !selectedEntry.usdAssetId)) {
        throw new Error('Pinned USD asset is not configured for Rail B payouts')
      }
      const audit = await auditNclSeriesLive({ arkServerUrl: operatorInfo.url, series: selectedEntry.series })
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

      let payoutPkScriptHex = userPkScriptHex
      let pinnedPayoutAmount: bigint | undefined
      let minCoinExpiry: number | undefined
      let pendingSatora: PendingNclSatoraSwap | undefined
      let satoraBindingCheck:
        | {
            vhtlcAddress: string
            createdFundSats: bigint
            swapMinSats: bigint
            swapMaxSats: bigint
            vhtlcRefundLocktimeSec: number
            evmRefundLocktimeSec?: number
            swapCreatedAtSec: number
            fundingCoins: Awaited<ReturnType<typeof selectWalletFundingCoins>>
          }
        | undefined

      if (satoraActive) {
        if (!usdcSession) {
          throw new Error('Unlock your USD account before borrowing dollars')
        }
        const fundingCoins = await selectWalletFundingCoins(svcWallet)
        const satoraMod = await import('../../../../lib/usdc/satora')
        const client = await satoraMod.satoraClient(usdcSession, operatorInfo.url)
        const satoraQuote = await satoraMod.quoteToUsdc(client, preview.payoutAmount)
        if (satoraQuote.maxSats > BigInt(0) && preview.payoutAmount > satoraQuote.maxSats) {
          throw new Error('This amount exceeds Satora’s current per-swap limit. Try a smaller amount.')
        }
        if (satoraQuote.minSats > BigInt(0) && preview.payoutAmount < satoraQuote.minSats) {
          throw new Error('This amount is below Satora’s minimum swap size. Try a larger amount.')
        }
        const swap = await satoraMod.createToUsdcSwap(client, usdcSession, preview.payoutAmount, offchainAddr, {
          arkServerPubkey: serverKeyHex,
          network,
        })
        createdSatoraSwapId = swap.record.id
        if (!swap.vhtlcRefundLocktimeSec) {
          throw new Error('Satora swap missing verified VHTLC refund locktime')
        }
        const created = satoraMod.createdTerms(swap.record)
        const minTargetUsdc = (satoraQuote.targetAmount * BigInt(98)) / BigInt(100)
        if (created.targetAmount < minTargetUsdc) {
          throw new Error('Satora USD payout dropped more than 2% from the quoted amount. Nothing was sent.')
        }
        payoutPkScriptHex = arkAddressToPkScriptHex(swap.vhtlcAddress)
        pinnedPayoutAmount = BigInt(swap.fundSats)
        minCoinExpiry = swap.vhtlcRefundLocktimeSec + NCL_SATORA_MIN_COIN_EXPIRY_MARGIN_S
        const targetUsdcAtomic = created.targetAmount > BigInt(0) ? created.targetAmount : satoraQuote.targetAmount
        pendingSatora = {
          record: swap.record,
          // 6-decimal USDC base units -> USD cents (rounded to nearest cent)
          targetUsdcCents: (targetUsdcAtomic + BigInt(5_000)) / BigInt(10_000),
        }
        satoraBindingCheck = {
          vhtlcAddress: swap.vhtlcAddress,
          createdFundSats: BigInt(swap.fundSats),
          swapMinSats: satoraQuote.minSats,
          swapMaxSats: satoraQuote.maxSats,
          vhtlcRefundLocktimeSec: swap.vhtlcRefundLocktimeSec,
          evmRefundLocktimeSec: swap.record.evmTerms?.refundLocktime,
          swapCreatedAtSec: swap.swapCreatedAtSec ?? Math.floor(swap.record.createdAt / 1000),
          fundingCoins,
        }
      }

      const now = Math.floor(Date.now() / 1000)
      const prevOpen = unfundedOpenQuoteRef.current
      const replaceOpenByDesk =
        prevOpen && prevOpen.seriesId === selectedEntry.series.seriesId
          ? { [prevOpen.deskUrl.replace(/\/+$/, '')]: prevOpen.quoteId }
          : undefined
      const { best, errors } = await requestBestNclOpenQuote({
        deskUrls: selectedEntry.deskUrls,
        series: selectedEntry.series,
        loanAmountCents: parsedLoanCents,
        payoutRail,
        userPkHex,
        userPayoutKeyHex,
        payoutPkScriptHex, // Always pin caller-chosen script or verified Satora VHTLC (Case A)!
        maxCollateralSats,
        ...(walletSpotCents > 0 ? { walletSpotCents, minOpeningLtv: NCL_MIN_OPENING_LTV } : {}),
        ...(pinnedPayoutAmount !== undefined ? { pinnedPayoutAmount } : {}),
        ...(minCoinExpiry !== undefined ? { minCoinExpiry } : {}),
        ...(replaceOpenByDesk ? { replaceQuoteIdByDesk: replaceOpenByDesk } : {}),
        ...(payoutRail === 'usd'
          ? { expectedUsdAssetId: cfg.pinnedUsdAssetId!, expectedUsdDecimals: cfg.pinnedUsdDecimals }
          : {}),
        serverKeyHex,
        pinnedEmulatorKeyHex,
        nowSec: now,
      })
      if (!best) throw new Error(errors[0]?.error ?? 'No verified market maker quote available')
      if (satoraBindingCheck) {
        verifyNclSatoraSwapBinding({
          quote: best,
          ...satoraBindingCheck,
          nowSec: now,
        })
      }
      unfundedOpenQuoteRef.current = {
        deskUrl: best.deskUrl,
        quoteId: best.quoteId,
        seriesId: selectedEntry.series.seriesId,
      }
      pendingSwapIdRef.current = createdSatoraSwapId
      createdSatoraSwapId = null
      setFirmOpen({
        series: selectedEntry.series,
        quote: best,
        quotedAt: now,
        ...(pendingSatora ? { satoraSwap: pendingSatora } : {}),
      })
    } catch (err) {
      if (createdSatoraSwapId) void forgetPendingSwap(createdSatoraSwapId)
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
    operatorInfo.url,
    network,
    firmLoading,
    busy,
    clearFirmOpen,
    forgetPendingSwap,
    payoutRail,
    satoraActive,
    usdcSession,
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
      clearFirmOpen()
      return false
    }
    confirmingRef.current = true
    setBusy(true)
    setActionError('')
    const swap = firmOpen.satoraSwap
    // Take ownership of the quote & Satora swap so neither is ever replaced or forgotten once funding starts.
    unfundedOpenQuoteRef.current = null
    pendingSwapIdRef.current = null
    if (swap) recordSwap(swap.record)
    try {
      const finalRecord = await executeNclOpen({
        wallet: svcWallet,
        series: firmOpen.series,
        quote: firmOpen.quote,
        ...(swap
          ? {
              satora: {
                swapId: swap.record.id,
                targetUsdc: swap.record.targetAmount,
                markSwapFunded: (swapId, fillTxid) => {
                  const existing = loadUsdcSwaps().find((s) => s.id === swapId) ?? swap.record
                  const updated: UsdcSwapRecord = {
                    ...existing,
                    funded: true,
                    arkadeTxid: fillTxid,
                    updatedAt: Date.now(),
                  }
                  saveUsdcSwap(updated)
                  recordSwap(updated)
                },
              },
            }
          : {}),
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
  }, [firmOpen, svcWallet, busy, clearFirmOpen, recordSwap, recordNclPosition, refreshCatalog, onOpened])

  const requestEarlyExit = useCallback(
    async (pos: NclPositionRecord, mode: 'cashless' | 'usd_repay') => {
      if (!svcWallet || !network) return
      const seq = ++exitQuoteSeq.current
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

        const activeOnSeries = nclPositions.filter(
          (p) => p.seriesId === pos.seriesId && (p.status === 'open' || p.status === 'exiting'),
        ).length
        const posQty = BigInt(pos.btcNotionalSats)
        const liveBal = longBalances.get(pos.seriesId)
        const qty =
          activeOnSeries > 1 ? (liveBal !== undefined && liveBal < posQty ? liveBal : posQty) : (liveBal ?? posQty)
        const prevExit = unfundedExitQuoteRef.current
        const replaceExitByDesk =
          prevExit && prevExit.seriesId === pos.seriesId
            ? { [prevExit.deskUrl.replace(/\/+$/, '')]: prevExit.quoteId }
            : undefined
        const { best, errors } = await requestBestNclExitQuote({
          deskUrls,
          series,
          mode,
          btcNotionalSats: qty,
          userPkHex: pos.userPkHex,
          userPayoutKeyHex: pos.userPayoutKeyHex,
          serverKeyHex,
          pinnedEmulatorKeyHex,
          ...(replaceExitByDesk ? { replaceQuoteIdByDesk: replaceExitByDesk } : {}),
        })
        if (seq !== exitQuoteSeq.current) return
        if (!best) throw new Error(errors[0]?.error ?? 'No verified exit quote available')
        unfundedExitQuoteRef.current = { deskUrl: best.deskUrl, quoteId: best.quoteId, seriesId: pos.seriesId }
        setExitQuote(best)
      } catch (err) {
        if (seq !== exitQuoteSeq.current) return
        setActionError(err instanceof Error ? err.message : 'Early exit quote failed')
      } finally {
        if (seq === exitQuoteSeq.current) setExitQuotingId(null)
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
      nclPositions,
    ],
  )

  const confirmEarlyExit = useCallback(
    async (pos: NclPositionRecord): Promise<boolean> => {
      if (!svcWallet || !exitQuote || busy || confirmingRef.current) return false
      if (Math.floor(Date.now() / 1000) >= exitQuote.deadline) {
        setActionError('Exit quote expired. Request a fresh exit quote.')
        setExitQuote(null)
        return false
      }
      confirmingRef.current = true
      unfundedExitQuoteRef.current = null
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
        return true
      } catch (err) {
        setActionError(err instanceof Error ? err.message : 'Early exit failed')
        return false
      } finally {
        confirmingRef.current = false
        setBusy(false)
      }
    },
    [svcWallet, exitQuote, busy, recordNclPosition, refreshCatalog],
  )

  const redeemAtMaturity = useCallback(
    async (pos: NclPositionRecord) => {
      if (!svcWallet || !operatorInfo.url || !cfg.emulatorUrl || busy) return
      setBusy(true)
      setActionError('')
      try {
        const res = await redeemNclLongAtMaturity({
          arkServerUrl: operatorInfo.url,
          emulatorUrl: cfg.emulatorUrl,
          svcWallet,
          position: pos,
          oracleUrls: cfg.oracleUrls,
        })
        recordNclPosition?.({
          ...toNclPositionBase(pos),
          status: 'redeemed',
          redeemTxid: res.txid,
          redeemPayoutSats: res.payoutSats.toString(),
          redeemSettlementCents: res.settlementCents.toString(),
          updatedAt: Math.floor(Date.now() / 1000),
        })
        toast.success(res.payoutSats > BigInt(0) ? 'Matured tokens redeemed' : 'Loan settled at maturity')
        void refreshCatalog()
      } catch (err) {
        setActionError(err instanceof Error ? err.message : 'Maturity redemption failed')
      } finally {
        setBusy(false)
      }
    },
    [svcWallet, operatorInfo.url, cfg.emulatorUrl, cfg.oracleUrls, busy, recordNclPosition, refreshCatalog],
  )

  const cancelExpiredIntent = useCallback(
    async (pos: NclPositionRecord, target: 'open' | 'exit') => {
      if (!operatorInfo.url || !cfg.emulatorUrl || busy) return
      setBusy(true)
      setActionError('')
      try {
        const res = await cancelNclIntentAfterDeadline({
          arkServerUrl: operatorInfo.url,
          emulatorUrl: cfg.emulatorUrl,
          position: pos,
          target,
        })
        const nowSec = Math.floor(Date.now() / 1000)
        if (res.outcome === 'already_filled') {
          if (target === 'open') {
            recordNclPosition?.({
              ...toNclPositionBase(pos),
              status: 'open',
              fillTxid: res.txid,
              updatedAt: nowSec,
            })
            toast.success('Loan is active')
          } else {
            const exitMode =
              pos.status === 'exiting' || (pos.status === 'recovery_needed' && pos.recoveryKind === 'exit')
                ? pos.exitMode
                : 'cashless'
            const exitMinBtcOutSats =
              pos.status === 'exiting' || (pos.status === 'recovery_needed' && pos.recoveryKind === 'exit')
                ? pos.exitMinBtcOutSats
                : pos.btcNotionalSats
            recordNclPosition?.({
              ...toNclPositionBase(pos),
              status: 'exited',
              exitTxid: res.txid,
              exitMode,
              exitMinBtcOutSats,
              updatedAt: nowSec,
            })
            toast.success('Early repayment already settled')
          }
        } else if (target === 'open') {
          if (pos.swapId) await forgetPendingSwap(pos.swapId)
          recordNclPosition?.({
            ...toNclPositionBase(pos),
            status: 'cancelled',
            ...(res.outcome === 'cancelled' ? { cancelTxid: res.txid } : {}),
            updatedAt: nowSec,
          })
          toast.success(res.outcome === 'cancelled' ? 'Locked Bitcoin refunded' : 'Cancelled unfunded loan')
        } else {
          recordNclPosition?.({
            ...clearNclExitIntentState(pos, nowSec),
            ...(res.outcome === 'cancelled' ? { cancelTxid: res.txid } : {}),
          })
          toast.success(
            res.outcome === 'cancelled' ? 'Tokens returned from exit intent' : 'Loan restored — nothing was sent',
          )
        }
        void refreshCatalog()
      } catch (err) {
        setActionError(err instanceof Error ? err.message : 'Cancel failed')
      } finally {
        setBusy(false)
      }
    },
    [operatorInfo.url, cfg.emulatorUrl, busy, forgetPendingSwap, recordNclPosition, refreshCatalog],
  )

  const checkLoanStatus = useCallback(
    async (pos: NclPositionRecord) => {
      if (!operatorInfo.url || busy) return
      setBusy(true)
      setActionError('')
      try {
        const updated = await reconcileLiveNclPosition({
          position: pos,
          arkServerUrl: operatorInfo.url,
          markSwapFunded: (swapId, fillTxid) => {
            const existing = loadUsdcSwaps().find((s) => s.id === swapId)
            if (!existing || existing.funded) return
            const next: UsdcSwapRecord = {
              ...existing,
              funded: true,
              arkadeTxid: fillTxid,
              updatedAt: Date.now(),
            }
            saveUsdcSwap(next)
            recordSwap(next)
          },
          onRecord: (rec) => recordNclPosition?.(rec),
        })
        if (updated.status === 'open') toast.success('Loan is active')
        else if (updated.status === 'exited') toast.success('Early repayment settled')
        void refreshCatalog()
      } catch (err) {
        setActionError(err instanceof Error ? err.message : 'Status check failed')
      } finally {
        setBusy(false)
      }
    },
    [operatorInfo.url, busy, recordNclPosition, recordSwap, refreshCatalog],
  )

  return {
    enabled,
    satoraActive,
    pinnedUsdAssetId: cfg.pinnedUsdAssetId ?? null,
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
    clearFirmOpen,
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
    checkLoanStatus,
  }
}
