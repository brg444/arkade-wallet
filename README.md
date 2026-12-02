# Arkade Wallet

A self-custodial Bitcoin and USD Progressive Web App built on the open-source [Arkade](https://github.com/arkade-os/arkd) protocol. Maintained as the `redesign` fork of [`arkade-os/wallet`](https://github.com/arkade-os/wallet), combining a portfolio-first mobile and desktop UI with a unified gasless USD account and non-custodial Bitcoin price predictions.

<p align="center">
  <table>
    <tr>
      <td align="center" width="25%">
        <img src="./mockup/home-light.png" alt="Portfolio Home (Light)" width="200" /><br />
        <sub><strong>Home (Light)</strong></sub>
      </td>
      <td align="center" width="25%">
        <img src="./mockup/home-dark.png" alt="Portfolio Home (Dark)" width="200" /><br />
        <sub><strong>Home (Dark)</strong></sub>
      </td>
      <td align="center" width="25%">
        <img src="./mockup/usd-account.png" alt="USD Account" width="200" /><br />
        <sub><strong>USD Account</strong></sub>
      </td>
      <td align="center" width="25%">
        <img src="./mockup/predict.png" alt="Bitcoin 5-minute Predict" width="200" /><br />
        <sub><strong>Predict</strong></sub>
      </td>
    </tr>
  </table>
</p>

<p align="center">
  <img src="./mockup/desktop-home.png" alt="Responsive desktop wallet shell" width="760" /><br />
  <sub><strong>Desktop Shell</strong></sub>
</p>

## Highlights

- **Portfolio-first UI & Desktop Shell** — Light and dark themes driven by a single design-token cascade (`src/tokens.css`, `src/app.css`), mobile bottom-sheet review flows, wide desktop sidebar navigation (`DesktopWalletShell`), privacy masking, and instant stored-home boot snapshots.
- **Unified USD Account** ([design & fund-safety spec](docs/usd-account.md)) — Native Circle USDC on Arbitrum One derived from the same BIP-39 mnemonic (`m/44'/60'/0'/0/0`). Gasless Arbitrum transfers and multi-chain Circle CCTP V2 sends (Ethereum, Base, Optimism, Polygon, Avalanche) via EIP-7702 Kernel V3.3 and Circle Paymaster v0.7, plus bidirectional gasless BTC ↔ USD swaps via Satora.
- **Predict (`PredictVaultV3`)** — Non-custodial 5-minute Bitcoin Higher/Lower options negotiated over Nostr RFQ (kind `24859`) with allowlisted desk checks, pinned oracle signatures, smallest-fit VTXO coin selection with concurrent spending, and standalone settlement, refund, and reboard flows.
- **Arkade Core** — Instant off-chain VTXO payments, Lightning sends and receives (LNURL + RFQ swaps), collaborative Bitcoin on-chain exits, Arkade Assets (mint, reissue, burn with Web Locks crash recovery), Ark notes, and encrypted Nostr backups.

## Architecture & Quality Gates

The production bundle is split into an eager core shell (`src/index.tsx`), 20 lazy-loaded secondary screens (`src/screens/routes.tsx`), a minified wallet service worker (`src/wallet-service-worker.ts`), and on-demand chunks for Satora/ZeroDev (`src/lib/usdc/`).

| Command | What it enforces |
| --- | --- |
| `pnpm typecheck` | Zero TypeScript errors (`tsc --noEmit`) |
| `pnpm lint` | Zero ESLint errors (`no-explicit-any` on prod `src/`, `react-hooks/rules-of-hooks`, `react-hooks/exhaustive-deps` on redesign verticals) |
| `pnpm format:check` | Prettier code style across `src/` |
| `pnpm check:arch` | Zero circular dependencies, zero cross-vertical (`predict` ↔ `usdc`) leaks, no new `lib -> upper-layer` imports, zero unreachable prod files |
| `pnpm csp:check` | `index.html` inline bootstrap SHA-256 hash parity with `public/_headers` and `nginx-security-headers.conf` |
| `pnpm test:unit` | Full Vitest unit & component suite |
| `pnpm build` | CSP check, git commit stamp, minified service worker, and production Vite bundle |

## Getting Started

### Prerequisites

- Node.js (see `.nvmrc`)
- `pnpm` >= 8
- Docker (optional, only required for local regtest / E2E tests)

### Install & Run

```bash
pnpm install
pnpm start
```

Opens the dev server at [http://localhost:3002](http://localhost:3002).

### Local Regtest & E2E Tests

Start the local Arkade regtest stack driven by `regtest/regtest.mjs` (no Nigiri required):

```bash
pnpm regtest:start
```

Fund a local regtest wallet (copy a `bcrt1...` address from **Receive**):

```bash
node regtest/regtest.mjs faucet <bcrt-address> <btc> --confirm
```

Run Playwright E2E tests against the running regtest stack (install browsers once with `pnpm exec playwright install`):

```bash
pnpm test:e2e
pnpm test:e2e --ui
```

Stop or tear down the stack with `pnpm regtest:stop` / `pnpm regtest:clean`.

> On CI (`.github/workflows/playwright.yml`), E2E files are split explicitly into `assets-send` (`asset.test.ts`, `send.test.ts`) and `core` (all other `src/test/e2e/*.test.ts`). Add new E2E specs to one of those groups so CI runs them.

## Environment Variables

Runtime `VITE_*` variables are injected at container startup via `docker-entrypoint.sh` (or at build time with Vite).

### Core

| Variable | Description | Example |
| --- | --- | --- |
| `VITE_ARK_SERVER` | Override the default Arkade server URL | `https://arkade.computer` |
| `VITE_DELEGATOR_URL` | Delegator service URL for the wallet service worker | `https://delegate.arkade.money` |
| `VITE_DELEGATE_ENABLED` | Enable default VTXO delegation | `true` |
| `VITE_LNURL_SERVER` | LNURL-pay server base URL | `https://lnurl.example.com` |
| `VITE_LNURL_DOMAIN` | Public Lightning address domain | `arkade.money` |
| `VITE_SOLVER_REGISTRY_URL` | Override swap solver registry index URL | `https://registry.example.com/index.json` |
| `VITE_VERIFIED_ASSETS_URL` | Verified Arkade asset registry JSON URL | `https://arklabshq.github.io/asset-registry/mutinynet.json` |
| `VITE_NOSTR_RELAY_URL` | Override Nostr relay URL for encrypted backups | `wss://relay.example.com` |
| `VITE_APP_VERSION` | Version string shown in support diagnostics | `1.2.3` |
| `VITE_CHATWOOT_WEBSITE_TOKEN` | Chatwoot support widget token | `your-token` |
| `VITE_CHATWOOT_BASE_URL` | Chatwoot server base URL | `https://app.chatwoot.com` |
| `VITE_SENTRY_DSN` | Sentry DSN (production only, disabled on localhost) | `https://...@sentry.io/...` |
| `VITE_MAX_PERCENTAGE` | Override max fee percentage threshold (default `10`) | `5` |
| `VITE_UTXO_MIN_AMOUNT` / `VITE_UTXO_MAX_AMOUNT` | Override boarding UTXO amount limits (sats) | `330` / `-1` |
| `VITE_VTXO_MIN_AMOUNT` / `VITE_VTXO_MAX_AMOUNT` | Override VTXO amount limits (sats) | `330` / `-1` |

### USD Account

Mainnet-only; see [docs/usd-account.md](docs/usd-account.md) for full details.

| Variable | Description | Default |
| --- | --- | --- |
| `VITE_USDC_ENABLED` | Set to `true` to enable the USD account on mainnet | `false` |
| `VITE_ARBITRUM_RPC_URL` | Arbitrum One JSON-RPC endpoint | `https://arb1.arbitrum.io/rpc` |
| `VITE_ARBITRUM_BUNDLER_URL` | ERC-4337 bundler RPC for gasless sends | `https://public.pimlico.io/v2/42161/rpc` |
| `VITE_ZERODEV_PROJECT_ID` | Optional ZeroDev v3 project ID (bundler fallback) | — |
| `VITE_SATORA_API_URL` | Override Satora swap API base URL | SDK default |
| `VITE_USDC_HISTORY_URL` | Optional Blockscout v2 API base (falls back to RPC logs) | — |
| `VITE_USDC_HISTORY_API_KEY` | Optional bearer token for the history indexer (**public**: bundled into client JS; use only a publishable or origin-restricted key, or proxy the indexer server-side) | — |

### Predict

Defaults point to the live mainnet `COINFLIP` desk and oracle pins; override for staging or custom desks:

| Variable | Description |
| --- | --- |
| `VITE_PREDICT_DEMO` | Set to `true` to run Predict in local demo mode |
| `VITE_PREDICT_DESK_PUBKEY` / `VITE_PREDICT_DESK_NAME` | Override desk Nostr pubkey (64 hex chars) and display name |
| `VITE_PREDICT_ORACLE_PUBKEY` | Override pinned oracle x-only pubkey |
| `VITE_PREDICT_ORACLE_URL` / `VITE_PREDICT_ORACLE_FIXING_URL` | Override oracle price-feed and fixing endpoints |
| `VITE_PREDICT_RELAYS` | Comma-separated Nostr RFQ relay URLs |
| `VITE_PREDICT_EMULATOR_URL` / `VITE_PREDICT_EXECUTOR_URL` | Override Arkade emulator / executor endpoints |
| `VITE_PREDICT_BACKUP_PUBKEY` | Override vault backup x-only pubkey |

## Docker & Deployment

Build and run locally with runtime environment injection:

```bash
docker build -t arkade-wallet .
docker run -p 8080:80 \
  -e VITE_ARK_SERVER=https://arkade.computer \
  -e VITE_USDC_ENABLED=true \
  arkade-wallet
```

### Content Security Policy

Static CSP headers live in `nginx-security-headers.conf` (Docker) and `public/_headers` (Cloudflare Pages):

- Setting `VITE_CHATWOOT_BASE_URL` to a non-default origin requires adding that origin to `script-src`.
- The inline theme bootstrap script in `index.html` is pinned by SHA-256 hash. `pnpm csp:check` runs on pre-commit, before `pnpm build`, and inside `Dockerfile`; run `pnpm csp:fix` after modifying that inline block.
- On Cloudflare Pages, disable edge features that inject inline scripts (Rocket Loader, Email Obfuscation), which the hash-only `script-src` blocks.

## App Links (`connect` & `send`)

External apps can deep-link into the wallet using `URLSearchParams`. The wallet prompts for approval before sharing an address or signing a payment and returns to `callback`.

- **Connect**: `https://arkade.money/?action=connect&callback=<https-url>`
  - Approved: `callback?address=<ark-address>&pubkey=<64-hex>`
  - Declined: `callback?error=denied`
- **Pay**: `https://arkade.money/?action=send&request=<percent-encoded-BIP21>&callback=<https-url>` (`callback` optional)
  - Sent: `callback?status=sent&txid=<txid>` (for on-chain swaps, deferred until the payout claim broadcasts)
  - Declined / malformed: `callback?error=denied` or `callback?error=invalid`

`callback` must be `https://` (or `http://` on `localhost`, `127.0.0.1`, or `[::1]`) and total query length must be under 6,000 characters. Installed Chromium PWAs also register the `web+arkade://` protocol handler (`public/manifest.json`).

## Operational Notes

- **Asset mint recovery**: Minting with a new control asset performs two issuances and stores a local recovery record before each submission (requires Web Locks and a secure context). If the first issuance is not spendable within 60 seconds, return to the mint screen to resume rather than clearing storage. Recovery records are local to the browser and not synced to Nostr backups.
- **macOS port 5000 conflict**: AirPlay Receiver binds port 5000 by default and conflicts with `pnpm regtest:start`. Disable it in **System Settings → General → AirDrop & Handoff → AirPlay Receiver**.
