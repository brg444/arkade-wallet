import { useContext } from 'react'
import { NavigationContext, Pages } from '../../providers/navigation'
import { FlowContext, emptyRecvInfo, emptySendInfo } from '../../providers/flow'
import { useTranslation } from '../../providers/language'
import { hapticLight } from '../../lib/haptics'
import Glyph from '../../icons/Glyph'

export default function HomeQuickActions({
  onReceive,
  onSend,
  receiveDisabled,
  sendDisabled,
}: {
  onReceive?: () => void
  onSend?: () => void
  receiveDisabled?: boolean
  sendDisabled?: boolean
} = {}) {
  const { navigate } = useContext(NavigationContext)
  const { setRecvInfo, setSendInfo } = useContext(FlowContext)
  const { t } = useTranslation()

  const handleReceive = () => {
    hapticLight()
    if (onReceive) return onReceive()
    setRecvInfo(emptyRecvInfo)
    navigate(Pages.ReceiveQRCode)
  }

  const handleSend = () => {
    hapticLight()
    if (onSend) return onSend()
    setSendInfo(emptySendInfo)
    navigate(Pages.SendForm)
  }

  return (
    <div className='home-actions' role='toolbar' aria-label={t('wallet.walletActions')}>
      <button
        type='button'
        className='button outline'
        data-testid='home-action-receive'
        onClick={handleReceive}
        disabled={receiveDisabled}
      >
        <span className='home-actions__label'>
          <Glyph name='arrowDownLeft' size={18} strokeWidth={2} />
          {t('wallet.receive')}
        </span>
      </button>
      <button
        type='button'
        className='button dark'
        data-testid='home-action-send'
        onClick={handleSend}
        disabled={sendDisabled}
      >
        <span className='home-actions__label'>
          <Glyph name='arrowUpRight' size={18} strokeWidth={2} />
          {t('wallet.send')}
        </span>
      </button>
    </div>
  )
}
