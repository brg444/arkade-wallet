import { ReactNode, createContext, useCallback, useContext, useMemo } from 'react'
import type { IntentFeeConfig } from '@arkade-os/sdk'
import { Vtxo } from '../lib/types'
import { OperatorContext } from './operator'

interface FeesContextProps {
  calcOffchainInputFee: (vtxo: Vtxo) => number
  calcOffchainOutputFee: (vtxo: Vtxo) => number
  calcOnchainInputFee: (vtxo: Vtxo) => number
  calcOnchainOutputFee: () => number
  /** The operator's programs as served, for the SDK's `Estimator`. */
  intentFee: () => IntentFeeConfig | undefined
}

export const FeesContext = createContext<FeesContextProps>({
  calcOffchainInputFee: () => 0,
  calcOffchainOutputFee: () => 0,
  calcOnchainOutputFee: () => 0,
  calcOnchainInputFee: () => 0,
  intentFee: () => undefined,
})

export const FeesProvider = ({ children }: { children: ReactNode }) => {
  const { operatorInfo } = useContext(OperatorContext)

  const feeConfig = operatorInfo.fees?.intentFee

  /**
   * Calculates the offchain input fee for a given vtxo.
   * @returns
   */
  const calcOffchainInputFee = useCallback((): number => {
    if (!feeConfig?.offchainInput) return 0
    return parseInt(feeConfig.offchainInput ?? '0', 10) // TODO
  }, [feeConfig?.offchainInput])

  /**
   * Calculates the offchain output fee for a given vtxo.
   * @returns
   */
  const calcOffchainOutputFee = useCallback((): number => {
    if (!feeConfig?.offchainOutput) return 0
    return parseInt(feeConfig.offchainOutput, 10)
  }, [feeConfig?.offchainOutput])

  /**
   * Calculates the onchain input fee for a given vtxo.
   * @returns
   */
  const calcOnchainInputFee = useCallback((): number => {
    if (!feeConfig?.onchainInput) return 0
    return parseInt(feeConfig.onchainInput ?? '0', 10) // TODO
  }, [feeConfig?.onchainInput])

  /**
   * Calculates the onchain output fee for a given vtxo.
   * @returns
   */
  const calcOnchainOutputFee = useCallback((): number => {
    if (!feeConfig?.onchainOutput) return 0
    return parseInt(feeConfig.onchainOutput ?? '0', 10) // TODO
  }, [feeConfig?.onchainOutput])

  const intentFee = useCallback(() => feeConfig, [feeConfig])

  const value = useMemo(
    () => ({
      calcOffchainInputFee,
      calcOffchainOutputFee,
      calcOnchainInputFee,
      calcOnchainOutputFee,
      intentFee,
    }),
    [calcOffchainInputFee, calcOffchainOutputFee, calcOnchainInputFee, calcOnchainOutputFee, intentFee],
  )

  return <FeesContext.Provider value={value}>{children}</FeesContext.Provider>
}
