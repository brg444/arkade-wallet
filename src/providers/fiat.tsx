import { ReactNode, createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react'
import { fiatDecimalsFor, FiatPrices, getPriceFeed } from '../lib/fiat'
import { readFiatPricesSnapshot, saveFiatPricesSnapshot } from '../lib/bootCache'
import { fromSatoshis, toSatoshis } from '../lib/format'
import Decimal from 'decimal.js'
import { Currencies, Unit } from '../lib/types'
import { ConfigContext } from './config'

type FiatContextProps = {
  toFiat: (satoshis?: number) => number
  toFiatAmount: (satoshis: number, currency: Currencies) => number
  fromFiat: (fiat?: number) => number
  fromFiatAmount: (amount: number, currency: Currencies) => number
  fiatDecimals: () => number
  /** There is a price for the configured currency, so a fiat figure is a figure and not a zero. */
  fiatReady?: boolean
  updateFiatPrices: () => void
}

const emptyFiatPrices: FiatPrices = { eur: 0, usd: 0, chf: 0, jpy: 0, gbp: 0, cny: 0, brl: 0 }

export const FiatContext = createContext<FiatContextProps>({
  toFiat: () => 0,
  toFiatAmount: () => 0,
  fromFiat: () => 0,
  fromFiatAmount: () => 0,
  fiatDecimals: () => 2,
  fiatReady: false,
  updateFiatPrices: () => {},
})

export const FiatProvider = ({ children }: { children: ReactNode }) => {
  const { config, updateConfig } = useContext(ConfigContext)
  const configRef = useRef(config)
  configRef.current = config

  const loadingRef = useRef(false)
  const [priceVersion, setPriceVersion] = useState(0)

  // The last known prices, if recent, until the feed answers: a returning wallet can then show
  // its balance in fiat on the first frame instead of a zero. Read once, not on every render.
  const storedPrices = useMemo(() => readFiatPricesSnapshot() ?? emptyFiatPrices, [])
  const prices = useRef<FiatPrices>(storedPrices)
  const selectedBitcoinUnit = config.unit
  const selectedCurrency = config.currency

  const fromFiatAmount = useCallback(
    (amount = 0, currency: Currencies) => {
      if (currency === Currencies.BTC) {
        return selectedBitcoinUnit === Unit.BTC ? toSatoshis(amount) : Math.floor(amount)
      }
      const rate =
        currency === Currencies.EUR
          ? prices.current.eur
          : currency === Currencies.CHF
            ? prices.current.chf
            : currency === Currencies.JPY
              ? prices.current.jpy
              : currency === Currencies.GBP
                ? prices.current.gbp
                : currency === Currencies.CNY
                  ? prices.current.cny
                  : currency === Currencies.BRL
                    ? prices.current.brl
                    : prices.current.usd
      return rate ? toSatoshis(Decimal.div(amount, rate).toNumber()) : 0
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [selectedBitcoinUnit, priceVersion],
  )
  const fromFiat = useCallback((fiat = 0) => fromFiatAmount(fiat, selectedCurrency), [fromFiatAmount, selectedCurrency])

  const toFiatAmount = useCallback(
    (sats = 0, currency: Currencies) => {
      if (currency === Currencies.BTC) {
        return selectedBitcoinUnit === Unit.BTC ? fromSatoshis(sats) : sats
      }
      const rate =
        currency === Currencies.EUR
          ? prices.current.eur
          : currency === Currencies.CHF
            ? prices.current.chf
            : currency === Currencies.JPY
              ? prices.current.jpy
              : currency === Currencies.GBP
                ? prices.current.gbp
                : currency === Currencies.CNY
                  ? prices.current.cny
                  : currency === Currencies.BRL
                    ? prices.current.brl
                    : prices.current.usd
      return Decimal.mul(fromSatoshis(sats), rate).toNumber()
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [selectedBitcoinUnit, priceVersion],
  )
  const toFiat = useCallback((sats = 0) => toFiatAmount(sats, selectedCurrency), [toFiatAmount, selectedCurrency])

  const fiatDecimals = useCallback(
    () => fiatDecimalsFor(selectedCurrency, selectedBitcoinUnit),
    [selectedCurrency, selectedBitcoinUnit],
  )
  const fiatReady = selectedCurrency === Currencies.BTC || toFiat(100_000_000) > 0

  const updateFiatPrices = useCallback(async () => {
    if (loadingRef.current) return
    loadingRef.current = true
    try {
      const pf = await getPriceFeed()
      if (pf) {
        prices.current = pf
        saveFiatPricesSnapshot(pf)
        setPriceVersion((v) => v + 1)
      } else if (!readFiatPricesSnapshot()) {
        // The feed failed and there are no prices from the last day: fall back to BTC. With recent
        // prices in hand the currency stays; they are what the wallet already shows.
        updateConfig({ ...configRef.current, currency: Currencies.BTC }, false)
      }
    } finally {
      loadingRef.current = false
    }
  }, [updateConfig])

  useEffect(() => {
    void updateFiatPrices()
  }, [updateFiatPrices])

  const value = useMemo(
    () => ({ fromFiat, fromFiatAmount, toFiat, toFiatAmount, fiatDecimals, fiatReady, updateFiatPrices }),
    [fromFiat, fromFiatAmount, toFiat, toFiatAmount, fiatDecimals, fiatReady, updateFiatPrices],
  )

  return <FiatContext.Provider value={value}>{children}</FiatContext.Provider>
}
