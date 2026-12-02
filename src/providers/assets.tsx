import { ReactNode, createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react'
import { consoleError } from '../lib/logs'
import { AspContext } from './asp'

const repo = 'https://raw.githubusercontent.com/ArkLabsHQ/asset-registry/master'
const MAX_ASSET_REGISTRY_ENTRIES = 10_000

type AssetsContextProps = {
  isRegistered: (assetId: string) => boolean
}

export const AssetsContext = createContext<AssetsContextProps>({
  isRegistered: () => false,
})

export const AssetsProvider = ({ children }: { children: ReactNode }) => {
  const { aspInfo } = useContext(AspContext)

  const [assetRegistry, setAssetRegistry] = useState<Set<string>>()

  const getRegistryUrl = (network: string): string => {
    if (!getRegistryFileName(network)) return ''
    const host = network === 'regtest' ? '/asset-registry' : repo
    return `${host}/${getRegistryFileName(network)}`
  }

  const getRegistryFileName = (network: string): string => {
    if (network === 'bitcoin') return 'mainnet.json'
    if (network === 'mutinynet') return 'mutinynet.json'
    if (network === 'regtest') return 'regtest.json'
    if (network === 'signet') return 'signet.json'
    return ''
  }

  useEffect(() => {
    setAssetRegistry(undefined)
    if (!aspInfo.network) return
    const url = getRegistryUrl(aspInfo.network)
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
        setAssetRegistry(new Set(data.slice(0, MAX_ASSET_REGISTRY_ENTRIES)))
      })
      .catch((error) => consoleError(error, 'Error fetching asset registry data:'))
    return () => {
      cancelled = true
    }
  }, [aspInfo.network])

  const isRegistered = useCallback(
    (assetId: string): boolean => {
      return assetRegistry?.has(assetId) ?? false
    },
    [assetRegistry],
  )

  const value = useMemo(() => ({ isRegistered }), [isRegistered])

  return <AssetsContext.Provider value={value}>{children}</AssetsContext.Provider>
}
