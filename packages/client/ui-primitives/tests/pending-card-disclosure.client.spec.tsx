// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { PendingCardDisclosure } from '@deepseek-ai/dsh-client-ui-primitives'

afterEach(cleanup)

/** A card in the shell's shape: its header binds the toggle the render argument hands over. */
function Card() {
  return (
    <PendingCardDisclosure summary="An approval is collapsed" expandLabel="Expand">
      {({ collapsed, controlsId, toggle }) => (
        <section>
          <button type="button" aria-expanded={!collapsed} aria-controls={controlsId} onClick={toggle}>
            Collapse
          </button>
          <input aria-label="Draft" defaultValue="" />
        </section>
      )}
    </PendingCardDisclosure>
  )
}

describe('PendingCardDisclosure', () => {
  it('renders the card expanded with no notice, and the toggle controls the card region', () => {
    render(<Card />)
    const collapse = screen.getByRole('button', { name: 'Collapse' })
    expect(collapse.getAttribute('aria-expanded')).toBe('true')
    const region = document.getElementById(collapse.getAttribute('aria-controls') ?? '')
    expect(region?.hidden).toBe(false)
    expect(region?.contains(screen.getByRole('textbox'))).toBe(true)
    expect(screen.queryByText('An approval is collapsed')).toBeNull()
    expect(screen.queryByRole('button', { name: 'Expand' })).toBeNull()
  })

  it('collapses to the one-line notice, keeps the card mounted, and moves focus to the expand entry', () => {
    render(<Card />)
    const collapse = screen.getByRole('button', { name: 'Collapse' })
    collapse.focus()
    const region = document.getElementById(collapse.getAttribute('aria-controls') ?? '') as HTMLElement
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'kept draft' } })
    fireEvent.click(collapse)
    expect(region.hidden).toBe(true)
    // The hidden card is out of the accessibility tree but still mounted, draft included.
    expect(screen.queryByRole('textbox')).toBeNull()
    expect((region.querySelector('input') as HTMLInputElement).value).toBe('kept draft')
    expect(screen.getByText('An approval is collapsed')).toBeTruthy()
    const expand = screen.getByRole('button', { name: 'Expand' })
    expect(expand.getAttribute('aria-expanded')).toBe('false')
    expect(expand.getAttribute('aria-controls')).toBe(region.id)
    expect(document.activeElement).toBe(expand)
  })

  it('expands back to the same card and returns focus to the control that collapsed it', () => {
    render(<Card />)
    const collapse = screen.getByRole('button', { name: 'Collapse' })
    const region = document.getElementById(collapse.getAttribute('aria-controls') ?? '') as HTMLElement
    collapse.focus()
    fireEvent.click(collapse)
    fireEvent.click(screen.getByRole('button', { name: 'Expand' }))
    expect(region.hidden).toBe(false)
    expect(screen.queryByText('An approval is collapsed')).toBeNull()
    expect(screen.queryByRole('button', { name: 'Expand' })).toBeNull()
    expect(collapse.getAttribute('aria-expanded')).toBe('true')
    expect(document.activeElement).toBe(collapse)
  })
})
