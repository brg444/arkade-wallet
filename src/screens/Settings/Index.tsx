import { useContext } from 'react'
import Lock from './Lock'
import Notifications from './Notifications'
import Backup from './Backup'
import Reset from './Reset'
import About from './About'
import Vtxos from './Vtxos'
import NotesForm from '../Wallet/Notes/Form'
import Operator from './Operator'
import Support from './Support'
import { OptionsContext, options } from '../../providers/options'
import { useIsDesktop } from '../../hooks/useIsDesktop'
import SettingsMenu from './Menu'
import Logs from './Logs'
import { SettingsOptions, SettingsSections } from '../../lib/types'
import Advanced from './Advanced'
import Display from './Display'
import Theme from './Theme'
import Currency from './Currency'
import BitcoinUnit from './BitcoinUnit'
import Password from './Password'
import Delegates from './Delegates'
import SettingsPageTransition from '../../components/SettingsPageTransition'
import Haptics from './Haptics'
import Contracts from './Contracts'
import Solvers from './Solvers'
import LanguageSettings from './Language'
import Lnurl from './Lnurl'
import Contacts from './Contacts'

function settingsContent(option: SettingsOptions): JSX.Element {
  switch (option) {
    case SettingsOptions.Menu:
      return <SettingsMenu />
    case SettingsOptions.Contacts:
      return <Contacts />
    case SettingsOptions.About:
      return <About />
    case SettingsOptions.Advanced:
      return <Advanced />
    case SettingsOptions.Backup:
      return <Backup />
    case SettingsOptions.Contracts:
      return <Contracts />
    case SettingsOptions.Delegates:
      return <Delegates />
    case SettingsOptions.BitcoinUnit:
      return <BitcoinUnit />
    case SettingsOptions.Display:
      return <Display />
    case SettingsOptions.Currency:
      return <Currency />
    case SettingsOptions.Haptics:
      return <Haptics />
    case SettingsOptions.Lnurl:
      return <Lnurl />
    case SettingsOptions.Lock:
      return <Lock />
    case SettingsOptions.Logs:
      return <Logs />
    case SettingsOptions.Language:
      return <LanguageSettings />
    case SettingsOptions.Notes:
      return <NotesForm />
    case SettingsOptions.Notifications:
      return <Notifications />
    case SettingsOptions.Password:
      return <Password />
    case SettingsOptions.Reset:
      return <Reset />
    case SettingsOptions.Operator:
      return <Operator />
    case SettingsOptions.Support:
      return <Support />
    case SettingsOptions.Solvers:
      return <Solvers />
    case SettingsOptions.Theme:
      return <Theme />
    case SettingsOptions.Vtxos:
      return <Vtxos />
    default:
      return <></>
  }
}

/** The setting a desktop window shows beside the menu before one is picked. */
export const DESKTOP_DEFAULT_SETTING = SettingsOptions.Display

/** Settings the menu lists itself, as opposed to the ones reached from inside another. */
export const isTopSetting = (option: SettingsOptions): boolean =>
  options.some(
    (o) => o.option === option && (o.section === SettingsSections.General || o.section === SettingsSections.Security),
  )

export default function Settings() {
  const { option, direction } = useContext(OptionsContext)
  const desktop = useIsDesktop()

  // Contacts has a page of its own on a desktop window, the list beside the contact
  if (desktop && option === SettingsOptions.Contacts) return <Contacts />

  if (desktop) {
    const shown = option === SettingsOptions.Menu ? DESKTOP_DEFAULT_SETTING : option
    return (
      // a desktop window keeps the menu beside whichever setting is open
      <div className='settings-desk' data-testid='settings-desk'>
        <aside className='settings-desk__menu'>
          <SettingsMenu />
        </aside>
        <section
          className={isTopSetting(shown) ? 'settings-desk__detail settings-desk__detail--top' : 'settings-desk__detail'}
        >
          <SettingsPageTransition direction={direction} optionKey={String(shown)}>
            {settingsContent(shown)}
          </SettingsPageTransition>
        </section>
      </div>
    )
  }

  return (
    <SettingsPageTransition direction={direction} optionKey={String(option)}>
      {settingsContent(option)}
    </SettingsPageTransition>
  )
}
