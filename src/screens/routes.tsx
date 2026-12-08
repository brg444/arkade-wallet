import { lazy, Suspense } from 'react'
import LoadingLogo from '../components/LoadingLogo'
import { Pages } from '../providers/navigation'
import Init from './Init/Init'
import Wallet from './Wallet/Index'
import Unavailable from './Wallet/Unavailable'
import Unlock from './Wallet/Unlock'

const AppIntentScreen = lazy(() => import('./AppIntent/Index'))
const InitConnect = lazy(() => import('./Init/Connect'))
const InitPassword = lazy(() => import('./Init/Password'))
const InitRestore = lazy(() => import('./Init/Restore'))
const InitSuccess = lazy(() => import('./Init/Success'))
const Activity = lazy(() => import('./Wallet/Activity'))
const ReceiveQRCode = lazy(() => import('./Wallet/Receive/QrCode'))
const ReceiveSuccess = lazy(() => import('./Wallet/Receive/Success'))
const SendDetails = lazy(() => import('./Wallet/Send/Details'))
const SendForm = lazy(() => import('./Wallet/Send/Form'))
const SendSuccess = lazy(() => import('./Wallet/Send/Success'))
const Transaction = lazy(() => import('./Wallet/Transaction'))
const AccountDetail = lazy(() => import('./Wallet/AccountDetail'))
const BitcoinDetail = lazy(() => import('./Wallet/BitcoinDetail'))
const InAppBrowser = lazy(() => import('./Wallet/InAppBrowser'))
const NotesForm = lazy(() => import('./Wallet/Notes/Form'))
const NotesRedeem = lazy(() => import('./Wallet/Notes/Redeem'))
const NotesSuccess = lazy(() => import('./Wallet/Notes/Success'))
const Predict = lazy(() => import('./Wallet/Predict/Index'))
const Sovereign = lazy(() => import('./Wallet/Sovereign/Index'))
const Usdc = lazy(() => import('./Wallet/Usdc/Index'))
const AdvancePage = lazy(() => import('./Wallet/Usdc/AdvancePage'))
const WalletScan = lazy(() => import('./Wallet/Scan'))
const WalletSwap = lazy(() => import('./Wallet/Swap/Index'))
const Settings = lazy(() => import('./Settings/Index'))
const Vtxos = lazy(() => import('./Settings/Vtxos'))
const AppAssets = lazy(() => import('./Apps/Assets/Index'))
const AppAssetDetail = lazy(() => import('./Apps/Assets/Detail'))
const AppAssetImport = lazy(() => import('./Apps/Assets/Import'))
const AppAssetMint = lazy(() => import('./Apps/Assets/Mint'))
const AppAssetMintSuccess = lazy(() => import('./Apps/Assets/MintSuccess'))
const AppAssetReissue = lazy(() => import('./Apps/Assets/Reissue'))
const AppAssetBurn = lazy(() => import('./Apps/Assets/Burn'))
const AppAssetsSettings = lazy(() => import('./Apps/Assets/Settings'))
const AppDfx = lazy(() => import('./Apps/Dfx/Index'))

const withSuspense = (element: JSX.Element): JSX.Element => <Suspense fallback={<LoadingLogo />}>{element}</Suspense>

export const pageComponent = (page: Pages): JSX.Element => {
  switch (page) {
    case Pages.Activity:
      return withSuspense(<Activity />)
    case Pages.AccountDetail:
      return withSuspense(<AccountDetail />)
    case Pages.BitcoinDetail:
      return withSuspense(<BitcoinDetail />)
    case Pages.AppAssets:
      return withSuspense(<AppAssets />)
    case Pages.AppAssetDetail:
      return withSuspense(<AppAssetDetail />)
    case Pages.AppAssetImport:
      return withSuspense(<AppAssetImport />)
    case Pages.AppAssetMint:
      return withSuspense(<AppAssetMint />)
    case Pages.AppAssetMintSuccess:
      return withSuspense(<AppAssetMintSuccess />)
    case Pages.AppAssetReissue:
      return withSuspense(<AppAssetReissue />)
    case Pages.AppAssetBurn:
      return withSuspense(<AppAssetBurn />)
    case Pages.AppAssetsSettings:
      return withSuspense(<AppAssetsSettings />)
    case Pages.AppDfx:
      return withSuspense(<AppDfx />)
    case Pages.AppIntent:
      return withSuspense(<AppIntentScreen />)
    case Pages.Init:
      return <Init />
    case Pages.InitConnect:
      return withSuspense(<InitConnect />)
    case Pages.InitRestore:
      return withSuspense(<InitRestore />)
    case Pages.InitPassword:
      return withSuspense(<InitPassword />)
    case Pages.InAppBrowser:
      return withSuspense(<InAppBrowser />)
    case Pages.InitSuccess:
      return withSuspense(<InitSuccess />)
    case Pages.Loading:
      return <LoadingLogo />
    case Pages.NotesRedeem:
      return withSuspense(<NotesRedeem />)
    case Pages.NotesForm:
      return withSuspense(<NotesForm />)
    case Pages.NotesSuccess:
      return withSuspense(<NotesSuccess />)
    case Pages.Predict:
      return withSuspense(<Predict />)
    case Pages.Sovereign:
      return withSuspense(<Sovereign />)
    case Pages.ReceiveQRCode:
      return withSuspense(<ReceiveQRCode />)
    case Pages.ReceiveSuccess:
      return withSuspense(<ReceiveSuccess />)
    case Pages.SendForm:
      return withSuspense(<SendForm />)
    case Pages.SendDetails:
      return withSuspense(<SendDetails />)
    case Pages.SendSuccess:
      return withSuspense(<SendSuccess />)
    case Pages.Settings:
      return withSuspense(<Settings />)
    case Pages.Transaction:
      return withSuspense(<Transaction />)
    case Pages.Unavailable:
      return <Unavailable />
    case Pages.Unlock:
      return <Unlock />
    case Pages.Usdc:
      return withSuspense(<Usdc />)
    case Pages.Advance:
      return withSuspense(<AdvancePage />)
    case Pages.Vtxos:
      return withSuspense(<Vtxos />)
    case Pages.Wallet:
      return <Wallet />
    case Pages.WalletScan:
      return withSuspense(<WalletScan />)
    case Pages.WalletSwap:
      return withSuspense(<WalletSwap />)
    default:
      return <></>
  }
}
