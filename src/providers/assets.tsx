import { ReactNode, createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react'
import { pinnedMutinynetUsdAssetId } from '../lib/accountAssets'
import { readAssetRegistrySnapshot, saveAssetRegistrySnapshot } from '../lib/bootCache'
import { consoleError } from '../lib/logs'
import { OperatorContext } from './operator'

const repo = 'https://raw.githubusercontent.com/ArkLabsHQ/asset-registry/master'
const MAX_ASSET_REGISTRY_ENTRIES = 10_000

const getRegistryFileName = (network: string): string => {
  if (network === 'bitcoin') return 'mainnet.json'
  if (network === 'mutinynet') return 'mutinynet.json'
  if (network === 'regtest') return 'regtest.json'
  if (network === 'signet') return 'signet.json'
  return ''
}

const getRegistryUrl = (network: string): string => {
  const fileName = getRegistryFileName(network)
  if (!fileName) return ''
  const host = network === 'regtest' ? '/asset-registry' : repo
  return `${host}/${fileName}`
}

type AssetsContextProps = {
  isRegistered: (assetId: string) => boolean
}

export const AssetsContext = createContext<AssetsContextProps>({
  isRegistered: () => false,
})

export const AssetsProvider = ({ children }: { children: ReactNode }) => {
  const { operatorInfo } = useContext(OperatorContext)

  const [assetRegistry, setAssetRegistry] = useState<Set<string> | undefined>(() => {
    const cached = readAssetRegistrySnapshot(operatorInfo.network)
    return cached ? new Set(cached.slice(0, MAX_ASSET_REGISTRY_ENTRIES)) : undefined
  })

  useEffect(() => {
    const cached = readAssetRegistrySnapshot(operatorInfo.network)
    setAssetRegistry(cached ? new Set(cached.slice(0, MAX_ASSET_REGISTRY_ENTRIES)) : undefined)
    if (!operatorInfo.network) return
    const url = getRegistryUrl(operatorInfo.network)
    if (!url) return
    let cancelled = false
    fetch(url)
      .then((response) => {
        if (!response.ok) throw new Error(`HTTP ${response.status}`)
        return response.json()
      })
      .then((data: unknown) => {
        if (cancelled) return
        if (!Array.isArray(data) || !data.every((id): id is string => typeof id === 'string')) {
          throw new Error('Invalid asset registry response')
        }
        const capped = data.slice(0, MAX_ASSET_REGISTRY_ENTRIES)
        saveAssetRegistrySnapshot(operatorInfo.network, capped)
        setAssetRegistry((current) => {
          if (current && current.size === capped.length && capped.every((id) => current.has(id))) {
            return current
          }
          return new Set(capped)
        })
      })
      .catch((error) => consoleError(error, 'Error fetching asset registry data:'))
    return () => {
      cancelled = true
    }
  }, [operatorInfo.network])

  const isRegistered = useCallback(
    (assetId: string): boolean => {
      if (assetRegistry?.has(assetId)) return true
      if (operatorInfo.network === 'mutinynet') {
        const pinnedUsd = pinnedMutinynetUsdAssetId()
        if (pinnedUsd && assetId.toLowerCase() === pinnedUsd) return true
      }
      return false
    },
    [operatorInfo.network, assetRegistry],
  )

  const value = useMemo(() => ({ isRegistered }), [isRegistered])

  return <AssetsContext.Provider value={value}>{children}</AssetsContext.Provider>
}
