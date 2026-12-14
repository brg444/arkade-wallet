export type ContractNetwork = 'bitcoin' | 'mutinynet' | 'regtest' | 'testnet' | 'signet'

export function parseContractNetwork(raw: string | undefined | null): ContractNetwork | undefined {
  const clean = (raw ?? '').trim().toLowerCase()
  if (clean === 'bitcoin' || clean === 'mainnet') return 'bitcoin'
  if (clean === 'mutinynet') return 'mutinynet'
  if (clean === 'regtest') return 'regtest'
  if (clean === 'testnet') return 'testnet'
  if (clean === 'signet') return 'signet'
  return undefined
}
