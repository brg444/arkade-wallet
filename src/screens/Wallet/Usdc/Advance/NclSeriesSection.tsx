import { useEffect, useState } from 'react'
import Button from '../../../../components/Button'
import ErrorMessage from '../../../../components/Error'
import SheetModal from '../../../../components/SheetModal'
import { computeNclOpeningLtv } from '../../../../lib/usdc/ncl'
import { btc, day, usd } from './rows'
import type { useNcl } from './useNcl'

const fmtPct = (ratio: number) => `${(ratio * 100).toFixed(1)}%`

/**
 * Compact trigger + bottom sheet for Standardized Tokenized Non-Callable Loans (NCL V1).
 * Keeps mobile Choose within a single viewport while enforcing a 2-step firm confirmation
 * (with explicit acknowledgement and live countdown) before any Bitcoin is sent.
 */
export default function NclSeriesSection({ ncl, now }: { ncl: ReturnType<typeof useNcl>; now: number }) {
  const [sheetOpen, setSheetOpen] = useState(false)
  const [acked, setAcked] = useState(false)

  const firm = ncl.firmOpen
  useEffect(() => {
    setAcked(false)
  }, [firm?.quote.quoteId])

  if (ncl.entries.length === 0) return null

  const selected = ncl.selectedEntry
  const preview = ncl.preview
  const firmSecondsLeft = firm ? Math.max(0, firm.quote.deadline - now) : 0
  const firmExpired = Boolean(firm && firmSecondsLeft <= 0 && !ncl.busy)
  const firmWalletLtv = firm
    ? (computeNclOpeningLtv(firm.quote.loanAmountCents, firm.quote.btcNotionalSats, ncl.walletSpotCents) ??
      firm.quote.openingLtv)
    : null
  const previewWalletLtv = preview
    ? (computeNclOpeningLtv(preview.loanAmountCents, preview.btcNotionalSats, ncl.walletSpotCents) ??
      preview.openingLtv)
    : null

  return (
    <>
      <button
        type='button'
        onClick={() => {
          ncl.clearError()
          ncl.clearFirmOpen()
          setSheetOpen(true)
        }}
        data-testid='ncl-series-trigger'
        className='mt-2 flex w-full items-center justify-between rounded-xl border border-black/10 px-3 py-2 text-left text-xs transition hover:bg-black/5 dark:border-white/10 dark:hover:bg-white/5'
      >
        <span className='font-medium'>Tokenized series (NCL)</span>
        <span className='opacity-70'>
          {ncl.entries.length} active · compare {selected?.deskUrls.length ?? 1} MM
          {(selected?.deskUrls.length ?? 1) === 1 ? '' : 's'}
        </span>
      </button>

      <SheetModal
        isOpen={sheetOpen}
        onClose={() => {
          if (ncl.busy) return
          ncl.clearFirmOpen()
          setSheetOpen(false)
        }}
        labelledBy='ncl-sheet-title'
        dismissible={!ncl.busy}
      >
        <div className='flex flex-col gap-3 pb-2' data-testid='ncl-series-section'>
          <h3 id='ncl-sheet-title' className='text-base font-semibold'>
            {firm ? 'Review firm loan terms' : 'Standardized tokenized series (NCL)'}
          </h3>
          {firm ? (
            <>
              <div className='rounded-xl bg-black/5 p-3 text-xs dark:bg-white/5'>
                <div className='mb-1 flex items-center justify-between'>
                  <span className='font-semibold'>{firm.series.symbol}</span>
                  <span className='opacity-70'>{firmExpired ? 'Expired' : `Held ${firmSecondsLeft}s`}</span>
                </div>
                <div className='flex justify-between py-0.5'>
                  <span className='opacity-70'>You lock (BTC Notional)</span>
                  <span className='font-medium'>{btc(firm.quote.btcNotionalSats, true)}</span>
                </div>
                <div className='flex justify-between py-0.5'>
                  <span className='opacity-70'>You receive today</span>
                  <span className='font-medium'>
                    {firm.quote.payoutRail === 'btc'
                      ? `${btc(firm.quote.payoutAmount, true)} (~${usd(Number(firm.quote.loanAmountCents) / 100, true)})`
                      : usd(Number(firm.quote.loanAmountCents) / 100, true)}
                  </span>
                </div>
                {firmWalletLtv !== null ? (
                  <div className='flex justify-between py-0.5'>
                    <span className='opacity-70'>Opening LTV</span>
                    <span className='font-medium' data-testid='ncl-firm-ltv'>
                      {fmtPct(firmWalletLtv)}
                    </span>
                  </div>
                ) : null}
                <div className='flex justify-between py-0.5'>
                  <span className='opacity-70'>Repayment at maturity</span>
                  <span className='font-medium'>{usd(Number(firm.quote.repaymentAmountCents) / 100, true)}</span>
                </div>
                <div className='flex justify-between py-0.5'>
                  <span className='opacity-70'>Upside cap</span>
                  <span className='font-medium'>
                    {firm.quote.capAmountCents ? usd(Number(firm.quote.capAmountCents) / 100, true) : 'No cap'}
                  </span>
                </div>
                <div className='flex justify-between py-0.5'>
                  <span className='opacity-70'>Maturity</span>
                  <span className='font-medium'>{day(Number(firm.series.expiry))}</span>
                </div>
                <div className='mt-1 text-[11px] opacity-60'>Winning MM: {firm.quote.mmId}</div>
              </div>

              <label className='flex cursor-pointer items-start gap-2 text-xs'>
                <input
                  type='checkbox'
                  checked={acked}
                  disabled={ncl.busy || firmExpired}
                  onChange={(e) => setAcked(e.target.checked)}
                  data-testid='ncl-firm-ack'
                  className='mt-0.5'
                />
                <span>
                  I lock {btc(firm.quote.btcNotionalSats, true)} until {day(Number(firm.series.expiry))} and never send
                  dollars back. If Bitcoin ends at or below {usd(Number(firm.series.strike1) / 100)}, nothing comes back
                  and I keep what I received.
                </span>
              </label>

              {ncl.actionError ? <ErrorMessage error text={ncl.actionError} /> : null}

              {firmExpired ? (
                <Button
                  label='Get fresh firm quote'
                  loading={ncl.firmLoading}
                  onClick={() => void ncl.prepareFirmOpen()}
                />
              ) : (
                <Button
                  label={`Confirm and lock ${btc(firm.quote.btcNotionalSats, true)}`}
                  loading={ncl.busy}
                  disabled={!acked || ncl.busy}
                  testId='ncl-firm-confirm'
                  onClick={() => {
                    void ncl.confirmFirmOpen().then((opened) => {
                      if (opened) setSheetOpen(false)
                    })
                  }}
                />
              )}
              <Button label='Back to series' secondary disabled={ncl.busy} onClick={() => ncl.clearFirmOpen()} />
            </>
          ) : (
            <>
              <div className='flex flex-col gap-2' role='radiogroup' aria-label='NCL series'>
                {ncl.entries.map((entry) => {
                  const isSelected = entry.series.seriesId === selected?.series.seriesId
                  const ind = entry.bestIndicative
                  const strikeUsd = Number(entry.series.strike1) / 100
                  const capUsd = entry.series.strike2 > BigInt(0) ? Number(entry.series.strike2) / 100 : null
                  return (
                    <button
                      key={entry.series.seriesId}
                      type='button'
                      role='radio'
                      aria-checked={isSelected}
                      onClick={() => {
                        ncl.clearError()
                        ncl.setSelectedSeriesId(entry.series.seriesId)
                      }}
                      className={`flex items-center justify-between rounded-xl border px-3 py-2.5 text-left transition ${
                        isSelected
                          ? 'border-current bg-black/5 dark:bg-white/10'
                          : 'border-black/10 hover:bg-black/5 dark:border-white/10 dark:hover:bg-white/5'
                      }`}
                    >
                      <div>
                        <div className='text-sm font-medium'>{entry.series.symbol}</div>
                        <div className='text-xs opacity-70'>
                          Strike {usd(strikeUsd)} · {capUsd ? `Cap ${usd(capUsd)}` : 'No cap'} ·{' '}
                          {day(Number(entry.series.expiry))}
                        </div>
                      </div>
                      {ind ? (
                        <div className='text-right'>
                          <div className='text-sm font-semibold'>{fmtPct(ind.openingLtv)} LTV</div>
                          <div className='text-xs opacity-70'>{fmtPct(ind.simpleApr)} APR</div>
                        </div>
                      ) : null}
                    </button>
                  )
                })}
              </div>

              {selected ? (
                <>
                  <div className='flex items-center gap-2'>
                    <label className='flex-1 text-xs'>
                      <span className='mb-1 block opacity-70'>Loan amount (USD)</span>
                      <input
                        type='text'
                        inputMode='decimal'
                        value={ncl.amountInput}
                        onChange={(e) => ncl.setAmountInput(e.target.value)}
                        className='w-full rounded-xl border border-black/15 bg-transparent px-3 py-2 text-sm dark:border-white/15'
                        data-testid='ncl-loan-amount'
                      />
                    </label>
                    {selected.usdAssetId ? (
                      <div className='text-xs'>
                        <span className='mb-1 block opacity-70'>Receive</span>
                        <div className='flex gap-1'>
                          {(['btc', 'usd'] as const).map((rail) => (
                            <button
                              key={rail}
                              type='button'
                              onClick={() => ncl.setPayoutRail(rail)}
                              className={`rounded-lg border px-2.5 py-2 text-xs font-medium uppercase ${
                                ncl.payoutRail === rail
                                  ? 'border-current bg-black/10 dark:bg-white/15'
                                  : 'border-black/10 opacity-70 dark:border-white/10'
                              }`}
                            >
                              {rail}
                            </button>
                          ))}
                        </div>
                      </div>
                    ) : null}
                  </div>

                  {preview ? (
                    <div className='rounded-xl bg-black/5 p-3 text-xs dark:bg-white/5'>
                      <div className='flex justify-between py-0.5'>
                        <span className='opacity-70'>Estimated BTC Notional</span>
                        <span className='font-medium'>{btc(preview.btcNotionalSats, true)}</span>
                      </div>
                      <div className='flex justify-between py-0.5'>
                        <span className='opacity-70'>Opening LTV · APR</span>
                        <span className='font-medium'>
                          {fmtPct(previewWalletLtv ?? preview.openingLtv)} · {fmtPct(preview.simpleApr)}
                        </span>
                      </div>
                      <div className='flex justify-between py-0.5'>
                        <span className='opacity-70'>Repayment at maturity</span>
                        <span className='font-medium'>{usd(Number(preview.repaymentAmountCents) / 100, true)}</span>
                      </div>
                      {preview.capAmountCents ? (
                        <div className='flex justify-between py-0.5'>
                          <span className='opacity-70'>Upside cap</span>
                          <span className='font-medium'>{usd(Number(preview.capAmountCents) / 100, true)}</span>
                        </div>
                      ) : null}
                      <div className='mt-1 text-[11px] opacity-60'>
                        Best estimate: {preview.mmId} ({ncl.previewCount} quote{ncl.previewCount === 1 ? '' : 's'}{' '}
                        compared)
                      </div>
                    </div>
                  ) : null}

                  {ncl.previewError ? <ErrorMessage error text={ncl.previewError} /> : null}
                  {ncl.actionError ? <ErrorMessage error text={ncl.actionError} /> : null}

                  <Button
                    label={preview ? 'Review firm terms' : 'Enter amount for quote'}
                    loading={ncl.firmLoading || ncl.previewLoading}
                    disabled={!preview || ncl.firmLoading}
                    testId='ncl-open-review'
                    onClick={() => void ncl.prepareFirmOpen()}
                  />
                </>
              ) : null}
            </>
          )}
        </div>
      </SheetModal>
    </>
  )
}
