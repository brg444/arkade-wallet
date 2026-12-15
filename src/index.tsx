import ReactDOM from 'react-dom/client'
import './tokens.css'
import './app.css'
import './index.css'
import App from './App'
import { OperatorProvider } from './providers/operator'
import { ConfigProvider } from './providers/config'
import { FiatProvider } from './providers/fiat'
import { FlowProvider } from './providers/flow'
import { NavigationProvider } from './providers/navigation'
import { NotificationsProvider } from './providers/notifications'
import { WalletProvider } from './providers/wallet'
import { OptionsProvider } from './providers/options'
import { LimitsProvider } from './providers/limits'
import { NudgeProvider } from './providers/nudge'
import { SwapsProvider } from './providers/swaps'
import { UsdcProvider } from './providers/usdc'
import { initSentryIfEnabled } from './lib/sentry'
import { FeesProvider } from './providers/fees'
import { AnnouncementProvider } from './providers/announcements'
import { ToastProvider } from './components/Toast'
import ErrorBoundary from './components/ErrorBoundary'
import { DevModeProvider } from './providers/devMode'
import { AssetsProvider } from './providers/assets'
import { BackupProvider } from './providers/backup'
import { LanguageProvider } from './providers/language'
import { reloadOnWorkerTakeover } from './lib/serviceWorkerTakeover'
import { fromRuntimeEnv } from './lib/constants'
import { watchViewportInset } from './lib/viewportInset'

// On takeover, not on updatefound: a page reloaded while the new worker still installs boots against the
// old one, which skipWaiting then retires mid-init, leaving "Connecting to service worker" for the 30s timeout.
reloadOnWorkerTakeover(navigator.serviceWorker, () => window.location.reload())

// Initialize Sentry lazily only in production and when DSN is provided
const sentryDsn = fromRuntimeEnv(import.meta.env.VITE_SENTRY_DSN)
void initSentryIfEnabled(sentryDsn)

// Drop the home indicator's inset when iOS already stops the page short of it.
watchViewportInset()

const root = ReactDOM.createRoot(document.getElementById('root') as HTMLElement)

root.render(
  // <React.StrictMode>
  <DevModeProvider>
    <NavigationProvider>
      <ConfigProvider>
        <LanguageProvider>
          <BackupProvider>
            <OperatorProvider>
              <AssetsProvider>
                <NotificationsProvider>
                  <FiatProvider>
                    <FlowProvider>
                      <WalletProvider>
                        <SwapsProvider>
                          <UsdcProvider>
                            <LimitsProvider>
                              <FeesProvider>
                                <OptionsProvider>
                                  <NudgeProvider>
                                    <AnnouncementProvider>
                                      <ToastProvider>
                                        <ErrorBoundary>
                                          <App />
                                        </ErrorBoundary>
                                      </ToastProvider>
                                    </AnnouncementProvider>
                                  </NudgeProvider>
                                </OptionsProvider>
                              </FeesProvider>
                            </LimitsProvider>
                          </UsdcProvider>
                        </SwapsProvider>
                      </WalletProvider>
                    </FlowProvider>
                  </FiatProvider>
                </NotificationsProvider>
              </AssetsProvider>
            </OperatorProvider>
          </BackupProvider>
        </LanguageProvider>
      </ConfigProvider>
    </NavigationProvider>
  </DevModeProvider>,
  // </React.StrictMode>,
)
