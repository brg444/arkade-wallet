import { useContext, useEffect, useRef, useState } from 'react'
import Button from '../../../components/Button'
import ButtonsOnBottom from '../../../components/ButtonsOnBottom'
import Content from '../../../components/Content'
import {
  Choice,
  ContractBody,
  ContractDesk,
  ContractList,
  Hero,
  HeroInput,
  LoseLine,
  AddBitcoinFoot,
  Notice,
  OptionsSheet,
  Terms,
  paneButton,
  takeRequestedContract,
  useContractPane,
} from '../../../components/Contract'
import Header from '../../../components/Header'
import IntroSheet, { introSeen } from '../../../components/IntroSheet'
import Keyboard, { type KeyboardInputMode } from '../../../components/Keyboard'
import Padded from '../../../components/Padded'
import Glyph from '../../../icons/Glyph'
import { useIsDesktop } from '../../../hooks/useIsDesktop'
import { usePredict } from '../../../hooks/usePredict'
import { prettyNumber, toSatoshis } from '../../../lib/format'
import { hapticLight, hapticSubtle } from '../../../lib/haptics'
import { type PredictKind } from '../../../lib/predict/constants'
import { formatCountdown, predictMultiplier, predictPayout, usdFromCents } from '../../../lib/predict/pricing'
import { FiatContext } from '../../../providers/fiat'
import { WalletContext } from '../../../providers/wallet'
import FirmPrice from './FirmPrice'
import PredictChart from './PredictChart'
import Track from './Track'
import { formatClockTime, formatSats, predictRow, predictTerms, t } from './rows'

const MAINNET_PRESETS = [25_000, 50_000, 75_000, 100_000]
const TESTNET_PRESETS = [25_000, 50_000, 100_000, 250_000]

type View = { name: 'choose' } | { name: 'list' } | { name: 'track'; id: string }

const PREDICT_INTRO_KEY = 'arkade-predict-intro-v1'

/** Predict's first-visit sketch: the price running up to the line before the close. */
const predictIntroArt = (
  <svg viewBox='0 0 320 112' aria-hidden='true'>
    <rect className='predict-chart__win' x='0' y='0' width='320' height='58' />
    <rect className='predict-chart__ahead' x='226' y='0' width='94' height='112' />
    <line className='predict-chart__line' x1='0' x2='320' y1='58' y2='58' />
    <line className='predict-chart__close' x1='319.5' x2='319.5' y1='0' y2='112' />
    <path
      className='predict-chart__price'
      d='M0,74 L18,68 L34,80 L52,71 L70,76 L88,60 L106,66 L124,52 L142,58 L160,47 L178,55 L196,41 L214,46 L226,38'
    />
    <circle className='predict-chart__halo' cx='226' cy='38' r='9' />
    <circle className='predict-chart__dot' cx='226' cy='38' r='4.5' />
  </svg>
)

export default function Predict() {
  const { fromFiat } = useContext(FiatContext)
  const { availableBalance, balance, balanceBreakdown } = useContext(WalletContext)
  const desktop = useIsDesktop()
  const pane = useContractPane()

  const {
    config,
    holderAddress,
    holderPubkey,
    market,
    windows,
    selectedExpiry,
    setSelectedExpiry,
    lineCents,
    higherMultiplier,
    lowerMultiplier,
    positions,
    refreshPositions,
    requestQuote,
    fundQuote,
    cancelPosition,
    settlePosition,
    refundVoidPosition,
  } = usePredict()

  const presets = config.profile.isMainnet ? MAINNET_PRESETS : TESTNET_PRESETS
  const [view, setView] = useState<View>({ name: 'choose' })
  const [kind, setKind] = useState<PredictKind>(2)
  const [introOpen, setIntroOpen] = useState(() => !introSeen(PREDICT_INTRO_KEY))
  const [stakeSats, setStakeSats] = useState<bigint>(BigInt(presets[0]!))
  const [stakeOpen, setStakeOpen] = useState(false)
  const [closeOpen, setCloseOpen] = useState(false)
  const [firmOpen, setFirmOpen] = useState(false)
  const [nowSec, setNowSec] = useState(() => Math.floor(Date.now() / 1000))

  useEffect(() => {
    const id = setInterval(() => setNowSec(Math.floor(Date.now() / 1000)), 1_000)
    return () => clearInterval(id)
  }, [])

  // Home asks for a contract by id; wait until positions load, then drop if not found.
  const requested = useRef<string | null>(null)
  const hadKey = useRef(false)
  useEffect(() => {
    if (requested.current === null) requested.current = takeRequestedContract('predict')
  }, [])
  useEffect(() => {
    if (!requested.current) return
    const pos = positions.find((p) => p.id === requested.current)
    if (pos) {
      requested.current = null
      setView({ name: 'track', id: pos.id })
      return
    }
    if (holderPubkey || holderAddress) {
      if (hadKey.current) requested.current = null
      else hadKey.current = true
    }
  }, [holderAddress, holderPubkey, positions])

  useEffect(() => {
    if (view.name !== 'choose') void refreshPositions()
  }, [view.name, refreshPositions])

  const stakeMin = config.profile.stakeMin
  const stakeMax = config.profile.stakeMax
  const overBalance = !config.demoMode && stakeSats > BigInt(availableBalance)
  const overBalanceMessage = (() => {
    if (!overBalance) return ''
    if (balance <= availableBalance) return t('send.insufficientFunds')
    const available = prettyNumber(availableBalance)
    const settling = (balanceBreakdown?.pendingSettlement ?? 0) + (balanceBreakdown?.reserved ?? 0)
    if (settling > 0) return t('predict.insufficientSettling', { available, amount: prettyNumber(settling) })
    const swapLocked = balanceBreakdown?.contractLocked ?? 0
    if (swapLocked > 0) return t('predict.insufficientSwapLocked', { available, amount: prettyNumber(swapLocked) })
    const boarding = balanceBreakdown?.boarding ?? 0
    if (boarding > 0) return t('predict.insufficientBoarding', { available, amount: prettyNumber(boarding) })
    const recoverable = balanceBreakdown?.recoverable ?? 0
    if (recoverable > 0) return t('predict.insufficientRecoverable', { available, amount: prettyNumber(recoverable) })
    return t('predict.insufficientAvailable', { available })
  })()
  const stakeError =
    stakeSats < stakeMin
      ? t('predict.stakeBelowMin', { min: prettyNumber(Number(stakeMin)) })
      : stakeSats > stakeMax
        ? t('predict.stakeAboveMax', { max: prettyNumber(Number(stakeMax)) })
        : overBalanceMessage
  // nothing pending would cover it either: the only way on is to add Bitcoin
  const needsBitcoin = overBalance && stakeError === overBalanceMessage && stakeSats > BigInt(balance)

  const ifRight = (stake: bigint, multiplier: number | null) =>
    multiplier == null ? undefined : t('predict.ifRight', { amount: formatSats(predictPayout(stake, multiplier)) })
  const multiplier = kind === 2 ? higherMultiplier : lowerMultiplier
  const estimate = multiplier != null && stakeSats > 0n ? predictPayout(stakeSats, multiplier) : null
  const canReview = Boolean(lineCents && selectedExpiry && estimate != null && estimate > stakeSats && !stakeError)
  // The close picker estimates each window as the hook does the selected one.
  const multiplierAt = (expiry: number) =>
    market && lineCents
      ? predictMultiplier({
          kind,
          spotCents: market.priceCents,
          lineCents,
          years: Math.max(60, expiry - nowSec) / (365.25 * 86_400),
          vol: market.vol,
        })
      : null

  const rows = positions.map((pos) => predictRow(pos, nowSec))
  const tracked = view.name === 'track' ? positions.find((pos) => pos.id === view.id) : undefined
  const list = <ContractList rows={rows} onSelect={(id) => setView({ name: 'track', id })} testId='predict-contracts' />

  if (!desktop && view.name === 'list') {
    return (
      <>
        <Header text={t('contract.yourContracts')} back={() => setView({ name: 'choose' })} />
        <Content>
          <Padded>{list}</Padded>
        </Content>
      </>
    )
  }

  const saveStake = (value: string, mode: KeyboardInputMode) => {
    const n = Number(value.replaceAll(',', ''))
    const sats = mode === 'fiat' ? fromFiat(n) : mode === 'btc' ? toSatoshis(n) : Math.floor(n)
    setStakeSats(BigInt(Math.max(0, Math.round(sats))))
    setStakeOpen(false)
  }

  if (stakeOpen && !desktop) {
    return (
      <div className='fixed inset-0 z-20 bg-[var(--bg)]'>
        <Keyboard
          back={() => setStakeOpen(false)}
          onSave={saveStake}
          saveLabel={t('common.save')}
          accessory={
            <div className='predict-presets' role='group' aria-label={t('predict.quickPicks')}>
              {presets.map((amount) => (
                <button
                  key={amount}
                  type='button'
                  className='predict-preset'
                  aria-pressed={stakeSats === BigInt(amount)}
                  data-testid={`predict-preset-${amount}`}
                  onClick={() => {
                    hapticSubtle()
                    setStakeSats(BigInt(amount))
                    setStakeOpen(false)
                  }}
                >
                  {prettyNumber(amount)}
                </button>
              ))}
              <p className='predict-presets__hint'>
                {t('predict.stakeRange', { min: prettyNumber(Number(stakeMin)), max: prettyNumber(Number(stakeMax)) })}
              </p>
            </div>
          }
        />
      </div>
    )
  }

  const aux = desktop
    ? pane.open
      ? {}
      : paneButton(rows, pane.toggle)
    : tracked
      ? {}
      : {
          auxIcon: <Glyph name='clock' size={22} strokeWidth={2} />,
          auxAriaLabel: t('contract.yourContracts'),
          auxFunc: () => setView({ name: 'list' }),
        }
  const header = (
    <Header
      text={t('predict.title')}
      back={tracked ? () => setView(desktop ? { name: 'choose' } : { name: 'list' }) : true}
      {...aux}
    />
  )

  const terms = lineCents ? predictTerms(kind, lineCents, selectedExpiry, stakeSats) : null
  const main = tracked ? (
    <Track
      key={tracked.id}
      position={tracked}
      priceCents={market?.priceCents ?? null}
      nowSec={nowSec}
      onCancel={cancelPosition}
      onSettle={settlePosition}
      onRefundVoid={refundVoidPosition}
    />
  ) : (
    <>
      <Content>
        <Padded>
          <ContractBody testId='predict-choose'>
            <Hero
              number={market ? usdFromCents(market.priceCents) : '—'}
              what={t('predict.bitcoinNow')}
              testId='predict-spot-price'
            />
            <div className='cx-optional'>
              <PredictChart
                samples={market?.samples ?? []}
                lineCents={lineCents}
                expiry={selectedExpiry}
                kind={kind}
                nowSec={nowSec}
              />
            </div>
            {market ? (
              <>
                <Choice
                  calls
                  label={t('predict.sideLabel')}
                  value={kind === 2 ? 'higher' : 'lower'}
                  onChange={(side) => setKind(side === 'higher' ? 2 : 3)}
                  testIdPrefix='predict-call'
                  options={[
                    {
                      id: 'higher',
                      label: t('predict.higher'),
                      icon: 'trendUp',
                      badge: higherMultiplier != null ? `${higherMultiplier.toFixed(2)}×` : undefined,
                    },
                    {
                      id: 'lower',
                      label: t('predict.lower'),
                      icon: 'trendDown',
                      badge: lowerMultiplier != null ? `${lowerMultiplier.toFixed(2)}×` : undefined,
                    },
                  ]}
                />
                {ifRight(stakeSats, multiplier) ? (
                  <p className='cx-note' data-testid='predict-call-note'>
                    {ifRight(stakeSats, multiplier)}
                  </p>
                ) : null}
              </>
            ) : (
              <>
                <div className='cx-skeleton' aria-hidden='true' />
                <p className='cx-note' role='status'>
                  {t('predict.readingPayout')}
                </p>
              </>
            )}
            <Terms
              rows={[
                {
                  label: t('predict.closesAt'),
                  value: selectedExpiry ? formatClockTime(selectedExpiry) : '—',
                  sub: t('predict.closesIn', { time: formatCountdown(selectedExpiry - nowSec) }),
                  onClick: () => setCloseOpen(true),
                  testId: 'predict-close-field',
                },
                {
                  label: t('predict.youStake'),
                  value: formatSats(stakeSats),
                  onClick: () => setStakeOpen(true),
                  testId: 'predict-stake-field',
                },
              ]}
            />
            {terms ? <LoseLine recap={terms.recap} disclosure={terms.disclosure} testId='predict-lose-line' /> : null}
          </ContractBody>
        </Padded>
      </Content>
      <ButtonsOnBottom>
        {needsBitcoin ? (
          <AddBitcoinFoot reason={stakeError} testId='predict-stake-error' />
        ) : (
          <>
            {stakeError ? <Notice tone='stop'>{stakeError}</Notice> : null}
            <Button
              label={t('contract.getFirmPrice')}
              disabled={!canReview}
              onClick={() => {
                hapticLight()
                setFirmOpen(true)
              }}
              testId='predict-firm-btn'
            />
          </>
        )}
      </ButtonsOnBottom>
    </>
  )

  return (
    <>
      <ContractDesk active={desktop} pane={list} paneOpen={pane.open} onHidePane={pane.toggle}>
        {header}
        {main}
      </ContractDesk>

      <OptionsSheet
        isOpen={closeOpen}
        onClose={() => setCloseOpen(false)}
        title={t('predict.closesAt')}
        value={selectedExpiry}
        onChange={setSelectedExpiry}
        testIdPrefix='predict-close'
        options={windows.map((expiry) => ({
          id: expiry,
          title: formatClockTime(expiry),
          sub: t('predict.closesIn', { time: formatCountdown(expiry - nowSec) }),
          right: ifRight(stakeSats, multiplierAt(expiry)),
        }))}
      />

      {/* a desktop window types the stake in place, with the usual amounts a click away */}
      <OptionsSheet
        isOpen={stakeOpen}
        onClose={() => setStakeOpen(false)}
        title={t('predict.youStake')}
        value={Number(stakeSats)}
        onChange={(amount) => setStakeSats(BigInt(amount))}
        testIdPrefix='predict-preset'
        options={presets.map((amount) => ({
          id: amount,
          title: formatSats(amount),
          right: ifRight(BigInt(amount), multiplier),
        }))}
      >
        <HeroInput
          label={t('predict.youStake')}
          value={stakeSats > 0n ? prettyNumber(Number(stakeSats)) : ''}
          onChange={(value) => setStakeSats(BigInt(value.replace(/[^0-9]/g, '') || '0'))}
          what={t('common.sats')}
          note={
            stakeError ||
            t('predict.stakeRange', { min: prettyNumber(Number(stakeMin)), max: prettyNumber(Number(stakeMax)) })
          }
          testId='predict-stake-input'
        />
      </OptionsSheet>

      <FirmPrice
        isOpen={firmOpen}
        onClose={() => setFirmOpen(false)}
        kind={kind}
        lineCents={lineCents ?? 0}
        expiry={selectedExpiry}
        stakeSats={stakeSats}
        demoMode={config.demoMode}
        nowSec={nowSec}
        requestQuote={requestQuote}
        fundQuote={fundQuote}
        onPlaced={(pos) => {
          setFirmOpen(false)
          setView({ name: 'track', id: pos.id })
        }}
      />
      <IntroSheet
        storageKey={PREDICT_INTRO_KEY}
        isOpen={introOpen}
        onClose={() => setIntroOpen(false)}
        art={predictIntroArt}
        title={t('predict.introTitle')}
        body={t('predict.introBody')}
        steps={[
          { icon: 'trendUp', title: t('predict.introPickTitle'), body: t('predict.introPick') },
          { icon: 'layers', title: t('predict.introStakeTitle'), body: t('predict.introStake') },
          { icon: 'clock', title: t('predict.introPaidTitle'), body: t('predict.introPaid') },
        ]}
        note={t('predict.introCustodyNote')}
        start={t('predict.introStart')}
        testId='predict-intro'
      />
    </>
  )
}
