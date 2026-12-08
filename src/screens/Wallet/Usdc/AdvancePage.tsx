import { useContext } from 'react'
import { NavigationContext } from '../../../providers/navigation'
import UsdcAdvance from './Advance'

export default function AdvancePage() {
  const { goBack } = useContext(NavigationContext)
  return <UsdcAdvance back={goBack} />
}
