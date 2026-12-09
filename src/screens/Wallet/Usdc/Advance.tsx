import { useEffect, useRef, useState } from 'react'
import Button from '../../../components/Button'
import ButtonsOnBottom from '../../../components/ButtonsOnBottom'
import Content from '../../../components/Content'
import {
  ContractBody,
  ContractDesk,
  ContractList,
  FirmPriceSheet,
  HeroInput,
  KeyValue,
  LoseLine,
  AddBitcoinFoot,
  Notice,
  OptionsSheet,
  paneButton,
  takeRequestedContract,
  Terms,
  useContractPane,
  type FirmPrice,
  type PickOption,
} from '../../../components/Contract'
import Header from '../../../components/Header'
import Padded from '../../../components/Padded'
import { useIsDesktop } from '../../../hooks/useIsDesktop'
import Glyph from '../../../icons/Glyph'
import { nextFridayExpirySec } from '../../../lib/usdc/collateralAdvanceLive'
import { useTranslation } from '../../../providers/language'
import { advanceRow, backAtEnd, btc, day, daysUntil, disclose, t, usd } from './Advance/rows'
import Track from './Advance/Track'
import { LTV_PRESETS, TENOR_PRESETS, useAdvance, type UsdcAdvanceOverrides } from './Advance/useAdvance'

export type { UsdcAdvanceOverrides } from './Advance/useAdvance'

type View = { kind: 'choose' } | { kind: 'list' } | { kind: 'track'; id: string }
type Picker = 'ltv' | 'until' | 'gains' | 'receive'

/** Unix seconds, ticking each second while a price is held and every 30s otherwise. */
function useNow(fast: boolean) {
  const [now, setNow] = useState(() => Math.floor(Date.now() / 1000))
  useEffect(() => {
    setNow(Math.floor(Date.now() / 1000))
    const timer = setInterval(() => setNow(Math.floor(Date.now() / 1000)), fast ? 1_000 : 30_000)
    return () => clearInterval(timer)
  }, [fast])
  return now
}

/** Get dollars: Choose with the firm price drawer, Track for each position, and the contracts list. */
export default function UsdcAdvance({ back, overrides }: { back: () => void; overrides?: UsdcAdvanceOverrides }) {
  const { t: tr } = useTranslation()
  const desktop = useIsDesktop()
  const pane = useContractPane()
  const [view, setView] = useState<View>({ kind: 'choose' })
  const [picker, setPicker] = useState<Picker>('ltv')
  const [pickerOpen, setPickerOpen] = useState(false)
  const [firmOpen, setFirmOpen] = useState(false)
  const a = useAdvance(overrides, (id) => {
    setFirmOpen(false)
    setView({ kind: 'track', id })
  })
  const now = useNow(firmOpen || a.closingTarget !== null)

  // Home and the desktop pane open a position on arrival.
  const requested = useRef<string | null>(null)
  useEffect(() => {
    if (requested.current === null) requested.current = takeRequestedContract('dollars')
  }, [])
  useEffect(() => {
    if (!requested.current) return
    const match = a.collateralPositions.find((pos) => pos.rfqId === requested.current)
    requested.current = null
    if (match) setView({ kind: 'track', id: match.rfqId })
  }, [a.collateralPositions])

  const select = (id: string) => {
    a.dismissClose()
    setView({ kind: 'track', id })
  }
  const rows = a.collateralPositions.map((pos) => advanceRow(pos, now))
  const tracked = view.kind === 'track' ? a.collateralPositions.find((pos) => pos.rfqId === view.id) : undefined
  const shown = tracked ? 'track' : view.kind === 'list' && !desktop ? 'list' : 'choose'
  const list = <ContractList rows={rows} onSelect={select} testId='collateral-positions' />

  const req = a.requestParams
  const d = a.disclosure
  const target = a.usableTargetUsd ?? 0
  const spot = a.spotCents ? a.spotCents / 100 : 0
  const strikeUsd = req ? req.strikeCents / 100 : 0
  const kept = (exact: boolean) =>
    t('dollars.the', { what: d && d.expectedUsdc === null ? btc(d.btcAdvanceSats, exact) : usd(target, exact) })
  const terms = (exact: boolean) =>
    req
      ? disclose({
          locked: btc(req.collateralSats, exact),
          kept: kept(exact),
          expirySec: req.expirySec,
          strikeCents: req.strikeCents,
          limitCents: req.limitCents,
        })
      : null
  const recap = req
    ? t('dollars.recap', { usd: usd(target), btc: btc(req.collateralSats), date: day(req.expirySec) })
    : ''
  const estimate = terms(false)

  const chooseError = a.errorFor('choose')
  const secondsLeft = Math.max(0, a.validUntil - now)
  const firm: FirmPrice =
    a.refused || (a.blocker && !a.busy)
      ? {
          state: 'refused',
          message: a.refused ? t('dollars.deskRefused', { amount: usd(target) }) : a.blocker,
          cta: t('dollars.changeAmount'),
          onCta: () => setFirmOpen(false),
        }
      : !req || !d || (!a.busy && a.preview.status !== 'ready')
        ? { state: 'fetching' }
        : secondsLeft <= 0 && !a.busy
          ? { state: 'expired', error: chooseError || undefined }
          : {
              state: 'held',
              number: a.promisesExactFloor
                ? usd(target, true)
                : d.expectedUsdc !== null
                  ? usd(d.expectedUsdc, true)
                  : btc(d.btcAdvanceSats, true),
              what: a.promisesExactFloor
                ? t('dollars.firmAtLeast')
                : d.expectedUsdc !== null
                  ? t('dollars.firmAbout')
                  : t('dollars.toYouToday'),
              secondsLeft,
              secondsHeld: Math.max(1, a.validUntil - a.quotedAt),
              disclosure: terms(true)!,
              ack: t('dollars.ack', {
                btc: btc(req.collateralSats, true),
                strike: usd(strikeUsd),
                date: day(req.expirySec),
              }),
              busy: a.busy,
              error: chooseError,
            }

  const lockRight = (option: typeof a.uncappedOption) =>
    option
      ? option.ok
        ? t('dollars.lockRight', { btc: btc(option.request.collateralSats) })
        : t('dollars.notOffered')
      : undefined
  const pickers: Record<
    Picker,
    {
      title: string
      value: string | number
      options: PickOption<string | number>[]
      pick: (id: string | number) => void
    }
  > = {
    ltv: {
      title: t('dollars.youGet'),
      value: a.ltvPct,
      options: LTV_PRESETS.map((pct) => ({
        id: pct,
        title: `${pct}%`,
        sub: a.spotCents
          ? t('dollars.noneBackAt', { price: usd(Math.round((a.spotCents * pct) / 100 / 100)) })
          : undefined,
      })),
      pick: (id) => a.setLtvPct(id as (typeof LTV_PRESETS)[number]),
    },
    until: {
      title: t('dollars.untilLabel'),
      value: a.tenorDays,
      options: TENOR_PRESETS.map((days) => {
        const sec = nextFridayExpirySec(days)
        return { id: days, title: day(sec), sub: t('dollars.days', { days: daysUntil(sec, now) }) }
      }),
      pick: (id) => a.setTenorDays(id as (typeof TENOR_PRESETS)[number]),
    },
    gains: {
      title: t('dollars.gains'),
      value: a.capped ? 'stop' : 'all',
      options: [
        { id: 'all', title: t('dollars.keepAll'), sub: t('dollars.keepAllSub'), right: lockRight(a.uncappedOption) },
        {
          id: 'stop',
          title: t('dollars.gainsStop', { cap: usd(a.capLimitCents / 100) }),
          sub: t('dollars.gainsStopSub'),
          right: lockRight(a.cappedOption),
        },
      ],
      pick: (id) => a.setCapped(id === 'stop' && a.cappedOption?.ok !== false),
    },
    receive: {
      title: t('dollars.receiveAs'),
      value: a.payoutMode,
      options: [
        {
          id: 'usdc',
          title: t('usdc.advanceDeliveryUsd'),
          sub: a.usdRail === 'arkade' ? t('dollars.receiveArkadeUsd') : t('dollars.receiveUsd'),
        },
        { id: 'btc', title: t('usdc.advanceDeliveryBtc'), sub: t('dollars.receiveBtc') },
      ],
      pick: (id) => a.pickPayoutMode(id as 'usdc' | 'btc'),
    },
  }
  const openPicker = (which: Picker) => () => {
    setPicker(which)
    setPickerOpen(true)
  }

  const choose = (
    <>
      <Content>
        <Padded>
          <ContractBody testId='collateral-advance-choose'>
            <HeroInput
              label={t('dollars.amountLabel')}
              value={`$${a.amountText}`}
              onChange={(value) => a.setAmount(value.replace(/\$/g, ''))}
              what={t('dollars.toYouToday')}
              note={
                a.preview.status === 'loading'
                  ? t('dollars.estimating')
                  : req && d
                    ? t('dollars.estimate', {
                        btc: btc(req.collateralSats),
                        worth: usd((Number(req.collateralSats) / 1e8) * spot),
                        cost: usd(d.allInCostUsd),
                        days: Math.round(d.tenorDays),
                      })
                    : t('dollars.upTo', { max: usd(a.maxAdvanceUsd) })
              }
              testId='collateral-advance-amount'
            />
            <Terms
              rows={[
                {
                  label: t('dollars.youGet'),
                  value: `${a.ltvPct}%`,
                  sub: t('dollars.ofValue'),
                  onClick: openPicker('ltv'),
                  testId: 'collateral-advance-ltv',
                },
                {
                  label: t('dollars.untilLabel'),
                  value: day(a.expirySec),
                  sub: t('dollars.days', { days: daysUntil(a.expirySec, now) }),
                  onClick: openPicker('until'),
                  testId: 'collateral-advance-term',
                },
                {
                  label: t('dollars.gains'),
                  value: a.capped ? t('dollars.gainsStop', { cap: usd(a.capLimitCents / 100) }) : t('dollars.keepAll'),
                  onClick: openPicker('gains'),
                  testId: 'collateral-advance-gains',
                },
                {
                  label: t('dollars.receiveAs'),
                  value: a.payoutMode === 'usdc' ? t('usdc.advanceDeliveryUsd') : t('usdc.advanceDeliveryBtc'),
                  onClick: openPicker('receive'),
                  testId: 'collateral-advance-receive',
                },
              ]}
            />
            {req && spot ? (
              <KeyValue
                testId='collateral-advance-ends'
                rows={[
                  [t('dollars.endsBelow', { price: usd(strikeUsd) }), t('dollars.nothingBack')],
                  [
                    t('dollars.endsToday', { price: usd(spot) }),
                    backAtEnd(req, spot) > 0
                      ? t('dollars.btcBack', { btc: btc(backAtEnd(req, spot)) })
                      : t('dollars.nothingBack'),
                  ],
                ]}
              />
            ) : null}
            {estimate ? <LoseLine recap={recap} disclosure={estimate} testId='collateral-advance-lose' /> : null}
          </ContractBody>
        </Padded>
      </Content>
      <ButtonsOnBottom>
        {a.needsBitcoin ? (
          <AddBitcoinFoot reason={a.blocker} testId='collateral-advance-error' />
        ) : (
          <>
            {a.blocker || (!a.refused && chooseError) ? (
              <Notice tone='stop' testId='collateral-advance-error'>
                {a.blocker || (!a.refused && chooseError)}
              </Notice>
            ) : null}
            <Button
              label={t('contract.getFirmPrice')}
              loading={a.preview.status === 'loading'}
              disabled={!a.canReview}
              testId='collateral-advance-review'
              onClick={() => {
                a.clearSubmit()
                if (a.validUntil <= Math.floor(Date.now() / 1000)) a.refreshPreview()
                setFirmOpen(true)
              }}
            />
          </>
        )}
      </ButtonsOnBottom>
      <OptionsSheet
        isOpen={pickerOpen}
        onClose={() => setPickerOpen(false)}
        title={pickers[picker].title}
        options={pickers[picker].options}
        value={pickers[picker].value}
        onChange={pickers[picker].pick}
        testIdPrefix={`collateral-advance-${picker}`}
      />
      <FirmPriceSheet
        isOpen={firmOpen}
        onClose={() => {
          if (a.stage === 'idle') setFirmOpen(false)
        }}
        recap={recap}
        price={firm}
        confirm={req ? t('dollars.lock', { btc: btc(req.collateralSats, true) }) : t('contract.getFirmPrice')}
        onConfirm={() => void a.handleConfirm()}
        onRetry={a.refreshPreview}
      />
    </>
  )

  const header = (
    <Header
      text={shown === 'list' ? t('contract.yourContracts') : tr('usdc.advanceTitle')}
      back={
        shown === 'choose'
          ? back
          : () => {
              a.dismissClose()
              setView({ kind: shown === 'track' && !desktop ? 'list' : 'choose' })
            }
      }
      {...(desktop
        ? pane.open
          ? {}
          : paneButton(rows, pane.toggle)
        : shown === 'choose'
          ? {
              auxIcon: <Glyph name='lines' size={22} strokeWidth={2} />,
              auxAriaLabel: t('contract.yourContracts'),
              auxFunc: () => setView({ kind: 'list' }),
            }
          : {})}
    />
  )
  return (
    <ContractDesk active={desktop} pane={list} paneOpen={pane.open} onHidePane={pane.toggle}>
      {header}
      {tracked ? (
        <Track key={tracked.rfqId} pos={tracked} advance={a} now={now} />
      ) : shown === 'list' ? (
        <Content>
          <Padded>{list}</Padded>
        </Content>
      ) : (
        choose
      )}
    </ContractDesk>
  )
}
