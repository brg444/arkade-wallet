import type { ReactNode } from 'react'
import Button from './Button'
import SheetModal from './SheetModal'
import Glyph, { type GlyphName } from '../icons/Glyph'
import { hapticLight } from '../lib/haptics'
import './IntroSheet.css'

export function introSeen(key: string): boolean {
  try {
    return localStorage.getItem(key) === '1'
  } catch {
    return true
  }
}

function markSeen(key: string) {
  try {
    localStorage.setItem(key, '1')
  } catch {
    // storage unavailable: the intro shows again next time, which is harmless
  }
}

export interface IntroStep {
  icon: GlyphName
  title: string
  body: string
}

/** A feature's first visit: a sketch, what it is in a sentence, three steps and one button. */
export default function IntroSheet({
  storageKey,
  isOpen,
  onClose,
  art,
  title,
  body,
  steps,
  note,
  start,
  testId,
}: {
  storageKey: string
  isOpen: boolean
  onClose: () => void
  art: ReactNode
  title: string
  body: string
  steps: IntroStep[]
  note?: string
  start: string
  testId: string
}) {
  const close = () => {
    markSeen(storageKey)
    onClose()
  }
  const titleId = `${testId}-title`
  return (
    <SheetModal isOpen={isOpen} onClose={close} labelledBy={titleId}>
      <div className='intro' data-testid={testId}>
        <div className='intro__art'>{art}</div>
        <h2 id={titleId} className='intro__title'>
          {title}
        </h2>
        <p className='intro__body'>{body}</p>
        <div className='intro__steps'>
          {steps.map((step) => (
            <div key={step.title} className='intro__step'>
              <span className='intro__well'>
                <Glyph name={step.icon} size={20} strokeWidth={2} />
              </span>
              <span className='intro__text'>
                <span className='intro__step-title'>{step.title}</span>
                <span className='intro__note'>{step.body}</span>
              </span>
            </div>
          ))}
        </div>
        {note ? (
          <p className='intro__note intro__note--after' data-testid={`${testId}-note`}>
            {note}
          </p>
        ) : null}
        <div className='intro__start'>
          <Button
            label={start}
            onClick={() => {
              hapticLight()
              close()
            }}
            testId={`${testId}-start`}
          />
        </div>
      </div>
    </SheetModal>
  )
}
