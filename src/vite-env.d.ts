// eslint-disable-next-line spaced-comment
/// <reference types="vite/client" />

interface ImportMetaEnv {
  readonly BASE_URL: string
  readonly VITE_SENTRY_DSN?: string
  readonly VITE_OPERATOR_URL?: string
  /** @deprecated Use VITE_OPERATOR_URL. */
  readonly VITE_ARK_SERVER?: string
  readonly VITE_DEV_MNEMONIC?: string
  readonly VITE_DEV_NSEC?: string
  readonly VITE_DEV_RESET_WALLET_ON_BOOT?: string
  readonly VITE_DEV_AUTO_INIT?: string
  readonly VITE_DELEGATOR_URL?: string
  readonly VITE_EMULATOR_PUBKEY?: string
  readonly VITE_SOLVER_REGISTRY_URL?: string
  readonly VITE_LNURL_SERVER?: string
  readonly VITE_LNURL_DOMAIN?: string
  readonly VITE_USDC_ENABLED?: string
  readonly VITE_ARBITRUM_RPC_URL?: string
  readonly VITE_ARBITRUM_BUNDLER_URL?: string
  readonly VITE_ZERODEV_PROJECT_ID?: string
  readonly VITE_SATORA_API_URL?: string
  readonly VITE_USDC_HISTORY_URL?: string
  readonly VITE_USDC_HISTORY_API_KEY?: string
  readonly VITE_SOVEREIGN_DESK_URL?: string
  readonly VITE_SOVEREIGN_EMULATOR_URL?: string
  readonly VITE_SOVEREIGN_EXECUTOR_URL?: string
  readonly VITE_SOVEREIGN_DESK_PUBKEY?: string
  readonly VITE_SOVEREIGN_DESKS?: string
  readonly VITE_SOVEREIGN_ORACLE_PUBKEY?: string
  readonly VITE_SOVEREIGN_ORACLE_B_PUBKEY?: string
  readonly VITE_SOVEREIGN_ORACLE_C_PUBKEY?: string
  readonly VITE_SOVEREIGN_BACKUP_PUBKEY?: string
  readonly VITE_SOVEREIGN_EMULATOR_PUBKEY?: string
  readonly VITE_ADVANCE_DESK_URL?: string
  readonly VITE_ADVANCE_EMULATOR_URL?: string
  readonly VITE_ADVANCE_EXECUTOR_URL?: string
  readonly VITE_ADVANCE_DESK_PUBKEY?: string
  readonly VITE_ADVANCE_ORACLE_PUBKEY?: string
  readonly VITE_ADVANCE_ORACLE_B_PUBKEY?: string
  readonly VITE_ADVANCE_ORACLE_C_PUBKEY?: string
  readonly VITE_ADVANCE_BACKUP_PUBKEY?: string
  readonly VITE_ADVANCE_EMULATOR_PUBKEY?: string
  readonly VITE_ADVANCE_MIN_USD?: string
  // Add other env variables as needed
}

interface ImportMeta {
  readonly env: ImportMetaEnv
}

interface Navigator {
  standalone?: boolean
}
