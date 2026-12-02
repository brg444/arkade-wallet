import { ReactNode } from 'react'
import FlexCol from './FlexCol'

interface ButtonsOnBottomProps {
  children: ReactNode
}

export default function ButtonsOnBottom({ children }: ButtonsOnBottomProps) {
  return (
    <footer className='buttons-on-bottom'>
      {/* Stacked buttons get their rhythm from this gap; Button carries no margin. */}
      <FlexCol gap='0.75rem' strech>
        {children}
      </FlexCol>
    </footer>
  )
}
