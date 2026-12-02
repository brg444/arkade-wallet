import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const haptics = vi.hoisted(() => ({ hapticTap: vi.fn(), hapticLight: vi.fn() }))
vi.mock('../../lib/haptics', () => haptics)

import Button, { ButtonOnInput } from '../../components/Button'

describe('Button', () => {
  beforeEach(() => {
    haptics.hapticTap.mockClear()
    haptics.hapticLight.mockClear()
  })

  it('maps the legacy boolean props to the same variant classes', () => {
    render(
      <>
        <Button label='Primary' onClick={() => {}} />
        <Button label='Secondary' secondary onClick={() => {}} />
        <Button label='Danger' red onClick={() => {}} />
        <Button label='Ghost' clear onClick={() => {}} />
        <Button label='Danger variant' variant='destructive' onClick={() => {}} />
      </>,
    )
    expect(screen.getByRole('button', { name: 'Primary' })).toHaveClass('button', 'dark')
    expect(screen.getByRole('button', { name: 'Secondary' })).toHaveClass('button', 'secondary')
    expect(screen.getByRole('button', { name: 'Danger' })).toHaveClass('button', 'red')
    expect(screen.getByRole('button', { name: 'Ghost' })).toHaveClass('button', 'clear')
    expect(screen.getByRole('button', { name: 'Danger variant' })).toHaveClass('button', 'red')
  })

  it('carries no inline layout styles; spacing belongs to the container', () => {
    render(<Button label='Continue' onClick={() => {}} testId='cta' />)
    const button = screen.getByTestId('cta')
    expect(button.getAttribute('style')).toBeNull()
    expect(screen.getByText('Continue').getAttribute('style')).toBeNull()
  })

  it('keeps the label in place while loading and blocks clicks', async () => {
    const onClick = vi.fn()
    render(<Button label='Reset wallet' loading onClick={onClick} testId='cta' />)
    const button = screen.getByTestId('cta')

    expect(button).toHaveAttribute('aria-busy', 'true')
    expect(button).toHaveAttribute('aria-disabled', 'true')
    expect(button).toHaveAccessibleName('Reset wallet')
    // The label stays rendered (hidden by CSS) so the button keeps its size.
    expect(button.querySelector('.button__content')).toHaveTextContent('Reset wallet')
    expect(button.querySelector('.button__spinner')).toHaveAttribute('aria-hidden', 'true')
    expect(button.querySelector('.pixel-loader')).toBeNull()

    await userEvent.click(button)
    expect(onClick).not.toHaveBeenCalled()
    expect(haptics.hapticTap).not.toHaveBeenCalled()
  })

  it('fires a tap haptic and the handler when enabled', async () => {
    const onClick = vi.fn()
    render(<Button label='Continue' onClick={onClick} />)
    await userEvent.click(screen.getByRole('button', { name: 'Continue' }))
    expect(haptics.hapticTap).toHaveBeenCalledTimes(1)
    expect(onClick).toHaveBeenCalledTimes(1)
  })

  it('renders the clear input pill with a class, not an inline style', async () => {
    const onClick = vi.fn()
    render(<ButtonOnInput ariaLabel='Clear' clear onClick={onClick} />)
    const pill = screen.getByRole('button', { name: 'Clear' })
    expect(pill).toHaveClass('pill-base', 'pill-base--clear')
    expect(pill.getAttribute('style')).toBeNull()
    await userEvent.click(pill)
    expect(haptics.hapticLight).toHaveBeenCalledTimes(1)
    expect(onClick).toHaveBeenCalledTimes(1)
  })
})
