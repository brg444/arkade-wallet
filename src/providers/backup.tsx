import { isExecutorEnabled } from '../lib/constants'
import { Config } from '../lib/types'
import { ConfigContext } from './config'
import { consoleError } from '@/lib/logs'
import { BackupEvent, NostrStorage } from '@/lib/nostr'
import { readSolverCards, saveSolverCards } from '@/lib/solverCards'
import { LocalCardInput } from '@arkade-os/solver-discovery'
import { ReactNode, createContext, useCallback, useContext, useEffect, useMemo, useRef } from 'react'

/**
 * What this wallet backs up to Nostr. Events written by older versions also
 * carry Boltz swap arrays; those keys are simply not read any more — the
 * loader ignores unknown fields, so an old backup still restores its config
 * and solver cards rather than failing.
 */
type NostrStorageData = {
  config?: Config
  solverCards?: LocalCardInput[]
}

type BackupContextProps = {
  backupAndUpdateConfig: (config: Config) => void
  backupConfig: (config: Config, force?: boolean) => Promise<void>
  backupSolverCards: (solverCards: LocalCardInput[], configOverride?: Config) => Promise<void>
  clearNostrBackup?: () => void
  fullBackup: (config: Config) => Promise<void>
  initialiseNostrBackup: (secKey: Uint8Array) => void
  restore: (secKey: Uint8Array, legacySecKey?: Uint8Array) => Promise<void>
}

export const BackupContext = createContext<BackupContextProps>({
  backupConfig: async () => {},
  backupAndUpdateConfig: () => {},
  backupSolverCards: async () => {},
  clearNostrBackup: () => {},
  initialiseNostrBackup: () => {},
  fullBackup: async () => {},
  restore: async () => {},
})

export const BackupProvider = ({ children }: { children: ReactNode }) => {
  const { config, updateConfig } = useContext(ConfigContext)

  const nostrStorage = useRef<NostrStorage | null>(null)

  // restore() awaits the network for up to 10s, so a closed-over config can still
  // be the pre-hydration default by the time it resolves (see wallet.tsx)
  const configRef = useRef(config)
  useEffect(() => {
    configRef.current = config
  }, [config])

  const initialiseNostrBackup = useCallback((seckey: Uint8Array) => {
    try {
      nostrStorage.current?.clear()
      nostrStorage.current = new NostrStorage(seckey)
    } catch (err) {
      consoleError(err, 'Failed to initialize NostrStorage:')
    }
  }, [])

  const clearNostrBackup = useCallback(() => {
    nostrStorage.current?.clear()
    nostrStorage.current = null
  }, [])

  /**
   * backup config to Nostr
   * @param config Config to backup
   */
  const backupConfig = useCallback(async (config: Config, force = false) => {
    if (!config.nostrBackup && !force) return
    const data: NostrStorageData = { config }
    await nostrStorage.current?.save(JSON.stringify(data))
  }, [])

  /**
   * backup and update config
   * @param config Config to backup and update
   */
  const backupAndUpdateConfig = useCallback(
    (config: Config) => {
      backupConfig(config).catch((err) => consoleError(err, 'backupAndUpdateConfig:'))
      updateConfig(config)
    },
    [backupConfig, updateConfig],
  )

  /**
   * backup solver cards to Nostr
   * @param solverCards LocalCardInput[] to backup
   */
  const backupSolverCards = useCallback(async (solverCards: LocalCardInput[], configOverride?: Config) => {
    const effectiveConfig = configOverride ?? configRef.current
    if (!effectiveConfig.nostrBackup) return
    const data: NostrStorageData = { solverCards }
    await nostrStorage.current?.save(JSON.stringify(data))
  }, [])

  /**
   * does a full backup of config and solver cards to Nostr
   * @param config
   */
  const fullBackup = useCallback(
    async (config: Config) => {
      const solverCards = readSolverCards()
      if (!solverCards.length) return backupConfig(config)
      await backupConfig(config)
      await backupSolverCards(solverCards, config)
    },
    [backupConfig, backupSolverCards],
  )

  /**
   * Initially data was saved in a unique event, until we reached the size limit.
   * Now we can have multiple events, so we need to load and merge them.
   * Events are sorted to have a deterministic order.
   * The map in swaps is used to avoid duplicates and use the latest data.
   * @returns Data stored on Nostr
   */
  const loadData = useCallback(async (providers?: NostrStorage[]): Promise<NostrStorageData> => {
    const nostrProviders = providers ?? (nostrStorage.current ? [nostrStorage.current] : [])

    if (nostrProviders.length === 0) return { config: undefined, solverCards: [] }

    const loaded = {
      config: null as Config | null,
      solverCards: [] as LocalCardInput[],
    }

    const perProvider = await Promise.all(nostrProviders.map((provider) => provider.load()))
    const events = perProvider.flat()

    // An event ranks by the earlier of its own timestamp and its arrival, so its
    // position never depends on a clock we don't control. Ids break ties.
    const sortKey = (e: BackupEvent) => Math.min(e.created_at, e.receivedAt)
    const sorted = events.sort((a, b) => sortKey(a) - sortKey(b) || a.id.localeCompare(b.id))

    for (const event of sorted) {
      if (!event.content) continue

      let data: NostrStorageData | null = null
      try {
        data = JSON.parse(event.content) as NostrStorageData
      } catch (err) {
        consoleError(err, 'Failed to parse Nostr backup event')
        continue
      }
      if (!data) continue

      if (data.config) loaded.config = data.config

      if (data.solverCards) loaded.solverCards = data.solverCards
    }

    return { config: loaded.config ?? undefined, solverCards: loaded.solverCards }
  }, [])

  /**
   * Restore data from Nostr, checking both the dedicated backup key and (if supplied)
   * the legacy wallet-identity backup key for backward-compatible migration.
   */
  const restore = useCallback(
    async (seckey: Uint8Array, legacySecKey?: Uint8Array) => {
      const providers = [new NostrStorage(seckey)]
      if (legacySecKey && (legacySecKey.length !== seckey.length || legacySecKey.some((b, i) => b !== seckey[i]))) {
        providers.push(new NostrStorage(legacySecKey))
      }

      const data = (await loadData(providers)) as NostrStorageData

      // a restored wallet registers with the Executor again, unless this build switches it off;
      // the operator stays the locally configured one
      if (data?.config)
        updateConfig({
          ...data.config,
          operatorUrl: configRef.current.operatorUrl,
          executor: isExecutorEnabled(),
          delegate: true,
        })

      // last, and non-fatal: a quota error writing cards must not fail a restore
      // whose config already landed, and a missing card is re-addable by hand
      if (data?.solverCards) {
        try {
          saveSolverCards(data.solverCards)
        } catch (err) {
          consoleError(err, 'failed to restore solver cards')
        }
      }
    },
    [loadData, updateConfig],
  )

  const value = useMemo(
    () => ({
      backupConfig,
      backupSolverCards,
      backupAndUpdateConfig,
      clearNostrBackup,
      initialiseNostrBackup,
      fullBackup,
      restore,
    }),
    [
      backupConfig,
      backupSolverCards,
      backupAndUpdateConfig,
      clearNostrBackup,
      initialiseNostrBackup,
      fullBackup,
      restore,
    ],
  )

  return <BackupContext.Provider value={value}>{children}</BackupContext.Provider>
}
