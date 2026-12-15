import { ReactNode, createContext, useCallback, useContext, useMemo } from 'react'
import { OperatorContext } from './operator'

enum TxType {
  utxo = 'utxo',
  vtxo = 'vtxo',
}

type LimitsContextProps = {
  amountIsAboveMaxLimit: (sats: number) => boolean
  amountIsBelowMinLimit: (sats: number) => boolean
  utxoTxsAllowed: () => boolean
  vtxoTxsAllowed: () => boolean
}

type LimitAmounts = {
  min: number
  max: number
}

type LimitTxTypes = Record<TxType, LimitAmounts>

const parseEnvLimit = (value: string | undefined): number | undefined => {
  if (value === undefined || value === '') return undefined
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : undefined
}

const resolveMinLimit = (
  envValue: string | undefined,
  aspMin: bigint | undefined,
  aspDust: bigint | undefined,
): number => {
  const fromEnv = parseEnvLimit(envValue)
  if (fromEnv !== undefined) return fromEnv
  return Number(aspMin || aspDust || -1)
}

const resolveMaxLimit = (envValue: string | undefined, aspMax: bigint | undefined): number => {
  const fromEnv = parseEnvLimit(envValue)
  if (fromEnv !== undefined) return fromEnv
  // Preserve 0n ("disabled") instead of coercing falsy 0n to -1 ("unlimited").
  return Number(aspMax ?? BigInt(-1))
}

export const LimitsContext = createContext<LimitsContextProps>({
  amountIsAboveMaxLimit: () => false,
  amountIsBelowMinLimit: () => false,
  utxoTxsAllowed: () => false,
  vtxoTxsAllowed: () => false,
})

export const LimitsProvider = ({ children }: { children: ReactNode }) => {
  const { operatorInfo } = useContext(OperatorContext)

  const limits = useMemo<LimitTxTypes>(() => {
    if (!operatorInfo.network || operatorInfo.unreachable) {
      return {
        utxo: { min: 0, max: -1 },
        vtxo: { min: 0, max: -1 },
      }
    }

    return {
      utxo: {
        min: resolveMinLimit(import.meta.env.VITE_UTXO_MIN_AMOUNT, operatorInfo.utxoMinAmount, operatorInfo.dust),
        max: resolveMaxLimit(import.meta.env.VITE_UTXO_MAX_AMOUNT, operatorInfo.utxoMaxAmount),
      },
      vtxo: {
        min: resolveMinLimit(import.meta.env.VITE_VTXO_MIN_AMOUNT, operatorInfo.vtxoMinAmount, operatorInfo.dust),
        max: resolveMaxLimit(import.meta.env.VITE_VTXO_MAX_AMOUNT, operatorInfo.vtxoMaxAmount),
      },
    }
  }, [
    operatorInfo.network,
    operatorInfo.unreachable,
    operatorInfo.utxoMinAmount,
    operatorInfo.utxoMaxAmount,
    operatorInfo.vtxoMinAmount,
    operatorInfo.vtxoMaxAmount,
    operatorInfo.dust,
  ])

  /**
   * Calculates the maximum allowed amount based on UTXO and VTXO limits.
   * Uses a decision matrix to determine the appropriate limit:
   * - If VTXO max is -1 (unlimited), return UTXO max or -1
   * - If VTXO max is 0, return UTXO max
   * - If UTXO max is <= 0, return VTXO max
   * - Otherwise, return the minimum of both limits
   * @returns The maximum allowed amount in satoshis, or -1 for unlimited
   *
   *              VTXO max amount
   *              |  -1 |   0 | 666 |
   *              +-----------------+
   * UTXO      -1 |  -1 |  -1 | 666 |
   * max        0 |  -1 |   0 | 666 |
   * amount   444 | 444 | 444 | 444 |
   *
   */
  const getMaxSatsAllowed = useCallback((): number => {
    const { utxo, vtxo } = limits
    if (vtxo.max === -1) return utxo.max > 0 ? utxo.max : -1
    if (vtxo.max === 0) return utxo.max
    if (utxo.max <= 0) return vtxo.max
    return utxo.max < vtxo.max ? utxo.max : vtxo.max
  }, [limits])

  // calculate absolute min sats available to send or receive
  // it should be the maximum between utxo and vtxo min amounts,
  // but we need to consider the special value -1 for 'no limits'
  //
  //              VTXO min amount
  //              |  -1 |   0 | 333 |
  //              +-----------------+
  // UTXO      -1 |  -1 |  -1 |  -1 |
  // min        0 |  -1 |   0 |   0 |
  // amount   444 |  -1 |   0 | 333 |
  //
  const getMinSatsAllowed = useCallback((): number => {
    const { utxo, vtxo } = limits
    return utxo.min < vtxo.min ? utxo.min : vtxo.min
  }, [limits])

  /**
   * Checks if the given amount exceeds the maximum allowed limit.
   * @param sats - The amount in satoshis to check
   * @returns true if the amount is above the maximum limit, false otherwise
   */
  const amountIsAboveMaxLimit = useCallback(
    (sats: number): boolean => {
      const maxAllowed = getMaxSatsAllowed()
      return maxAllowed === -1 ? false : sats > maxAllowed
    },
    [getMaxSatsAllowed],
  )

  /**
   * Checks if the given amount is below the minimum dust limit.
   * @param sats - The amount in satoshis to check
   * @returns true if the amount is below the minimum limit, false otherwise
   */
  const amountIsBelowMinLimit = useCallback(
    (sats: number) => {
      const minAllowed = getMinSatsAllowed()
      return minAllowed < 0 ? false : sats < minAllowed
    },
    [getMinSatsAllowed],
  )

  const utxoTxsAllowed = useCallback(() => limits.utxo.max !== 0, [limits.utxo.max])
  const vtxoTxsAllowed = useCallback(() => limits.vtxo.max !== 0, [limits.vtxo.max])

  const value = useMemo(
    () => ({
      amountIsAboveMaxLimit,
      amountIsBelowMinLimit,
      utxoTxsAllowed,
      vtxoTxsAllowed,
    }),
    [amountIsAboveMaxLimit, amountIsBelowMinLimit, utxoTxsAllowed, vtxoTxsAllowed],
  )

  return <LimitsContext.Provider value={value}>{children}</LimitsContext.Provider>
}
