import { useEffect, useRef } from 'react'
import { hapticLight } from '../lib/haptics'
import { holdBackLayer } from '../providers/navigation'
import { Drawer, DrawerContent } from '@/components/ui/drawer'

interface SheetModalProps {
  children?: React.ReactNode
  isOpen: boolean
  onClose: () => void
  labelledBy?: string
  dismissible?: boolean
}

export default function SheetModal({ children, isOpen, onClose, labelledBy, dismissible = true }: SheetModalProps) {
  const close = useRef(onClose)
  close.current = onClose
  const canDismiss = useRef(dismissible)
  canDismiss.current = dismissible

  useEffect(() => {
    if (!isOpen) return
    return holdBackLayer(() => {
      if (canDismiss.current) close.current()
    })
  }, [isOpen])

  const handleOpenChange = (open: boolean) => {
    if (!open && dismissible) {
      hapticLight()
      onClose()
    }
  }

  return (
    <Drawer open={isOpen} onOpenChange={handleOpenChange} dismissible={dismissible}>
      <DrawerContent className='mx-auto max-h-[90dvh] max-w-[640px]' aria-labelledby={labelledBy}>
        <div className='min-h-0 w-full flex-1 overflow-y-auto overscroll-contain px-4 pt-3 pb-5'>{children}</div>
      </DrawerContent>
    </Drawer>
  )
}
