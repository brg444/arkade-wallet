import { useContext } from 'react'
import ArrowIcon from '../icons/Arrow'
import { Option, OptionsContext, options } from '../providers/options'
import { useIsDesktop } from '../hooks/useIsDesktop'
import { SettingsOptions, SettingsSections } from '../lib/types'
import FlexCol from './FlexCol'
import { hapticSubtle } from '../lib/haptics'
import { cn } from '@/lib/utils'
import { NavigationContext, Pages } from '../providers/navigation'
import { getSettingsOptionLabel, useLanguage } from '../providers/language'

interface MenuProps {
  rows: Option[]
  styled?: boolean
}

/** The menu row an open setting belongs to, so the menu beside it on a desktop window can mark it. */
function menuRowFor(option: SettingsOptions): SettingsOptions {
  if (option === SettingsOptions.Menu) return SettingsOptions.Display
  if (option === SettingsOptions.Password) return SettingsOptions.Lock
  const section = options.find((o) => o.option === option)?.section
  if (section === SettingsSections.Display) return SettingsOptions.Display
  if (section === SettingsSections.Advanced) return SettingsOptions.Advanced
  return option
}

export default function Menu({ rows, styled }: MenuProps) {
  const { option: current, setOption } = useContext(OptionsContext)
  const desktop = useIsDesktop()
  const marked = desktop ? menuRowFor(current) : undefined
  const { navigate } = useContext(NavigationContext)
  const { language } = useLanguage()

  const selectOption = (option: SettingsOptions) => {
    hapticSubtle()
    if (option === SettingsOptions.ArkadeMint) {
      navigate(Pages.AppAssets)
      return
    }
    setOption(option)
  }

  return (
    <FlexCol gap='0' className={styled ? 'settings-row-group' : 'settings-row-group settings-row-group--plain'}>
      {rows.map(({ icon, option }) => (
        <button
          type='button'
          onClick={() => selectOption(option)}
          aria-current={marked === option ? 'page' : undefined}
          className={cn('settings-row', option === SettingsOptions.Reset && 'settings-row--danger')}
          key={option}
        >
          <span className='settings-row__main'>
            {styled ? <span className='settings-row__icon'>{icon}</span> : null}
            <span className='settings-row__label'>{getSettingsOptionLabel(language, option)}</span>
          </span>
          <span className='settings-row__chevron' aria-hidden='true'>
            <ArrowIcon />
          </span>
        </button>
      ))}
    </FlexCol>
  )
}
