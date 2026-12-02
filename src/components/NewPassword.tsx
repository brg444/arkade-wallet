import { type ChangeEvent, useEffect, useState } from 'react'
import InputPassword from './InputPassword'
import FlexCol from './FlexCol'
import CheckList from './CheckList'
import { StrengthBars, calcStrength } from './Strength'
import { MIN_USER_PASSWORD_LENGTH } from '../lib/passwordCrypto'
import { useTranslation } from '../providers/language'

interface NewPasswordProps {
  setLabel: (label: string) => void
  onNewPassword: (password: string | null) => void
}

export default function NewPassword({ onNewPassword, setLabel }: NewPasswordProps) {
  const { t } = useTranslation()
  const [confirm, setConfirm] = useState('')
  const [focus, setFocus] = useState('password')
  const [password, setPassword] = useState('')
  const [strength, setStrength] = useState(0)

  useEffect(() => {
    if (!password && !confirm) {
      onNewPassword('')
      setLabel(t('components.noPasswordYolo'))
      return
    }
    if (password.length < MIN_USER_PASSWORD_LENGTH) {
      onNewPassword(null)
      setLabel(t('components.passwordMinChars'))
      return
    }
    if (password !== confirm) {
      onNewPassword(null)
      setLabel(t('components.passwordsMustMatch'))
      return
    }
    onNewPassword(password)
    setLabel(t('components.savePassword'))
  }, [password, confirm])

  const handleChangePassword = (e: ChangeEvent<HTMLInputElement>) => {
    const pass = e.target.value
    setStrength(calcStrength(pass))
    setPassword(pass)
  }

  const handleChangeConfirm = (e: ChangeEvent<HTMLInputElement>) => setConfirm(e.target.value)

  const handleEnter = () => {
    if (!password) setFocus('password')
    else if (!confirm) setFocus('confirm')
  }

  const passwordChecks = [
    {
      text: t('components.passwordMinChars'),
      done: password.length > 7,
    },
    {
      text: t('components.passwordOneNumber'),
      done: /\d/.test(password),
    },
    {
      text: t('components.passwordSpecialChar'),
      done: /\W/.test(password),
    },
  ]

  return (
    <FlexCol gap='1.5em'>
      <FlexCol testId='new-password'>
        <InputPassword
          focus={focus === 'password'}
          label={t('components.password')}
          onChange={handleChangePassword}
          onEnter={handleEnter}
        />
        <StrengthBars strength={strength} />
        <CheckList data={passwordChecks} />
      </FlexCol>
      <FlexCol testId='confirm-password'>
        <InputPassword
          focus={focus === 'confirm'}
          label={t('components.confirmPassword')}
          onChange={handleChangeConfirm}
          onEnter={handleEnter}
        />
      </FlexCol>
    </FlexCol>
  )
}
