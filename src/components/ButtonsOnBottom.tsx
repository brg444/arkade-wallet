import { ReactNode } from 'react'
import FlexCol from './FlexCol'

interface ButtonsOnBottomProps {
  children: ReactNode
  /** Extra class for a screen that needs its own spacing; the default bar is unchanged. */
  className?: string
}

export default function ButtonsOnBottom({ children, className }: ButtonsOnBottomProps) {
  return (
    <footer className={className ? `buttons-on-bottom ${className}` : 'buttons-on-bottom'}>
      {/* Stacked buttons get their rhythm from this gap; Button carries no margin. */}
      <FlexCol gap='0.75rem' strech>
        {children}
      </FlexCol>
    </footer>
  )
}
