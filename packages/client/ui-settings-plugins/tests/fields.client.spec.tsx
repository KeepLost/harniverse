// @vitest-environment jsdom
/**
 * Field-control behavior: what a control renders for a staged draft, how an
 * overridden field offers its reset, and that a control never writes on its own.
 */

import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { SecretField, SelectField, ValueField } from '../src/client/fields.tsx'

afterEach(cleanup)

const frame = {
  id: 'field',
  label: 'Command timeout',
  hint: 'How long one command may run.',
  overriddenLabel: 'Overridden',
  resetLabel: 'Reset to default',
  invalidLabel: 'Enter a number.',
  disabled: false,
  overridden: false,
  invalid: false,
}

describe('ValueField', () => {
  it('stages every keystroke without writing', () => {
    const onEdit = vi.fn()
    render(<ValueField {...frame} text="60000" onEdit={onEdit} onReset={vi.fn()} />)

    fireEvent.change(screen.getByLabelText('Command timeout'), { target: { value: '9000' } })

    expect(onEdit).toHaveBeenCalledWith('9000')
  })

  it('renders the staged text it is given rather than a draft of its own', () => {
    const { rerender } = render(<ValueField {...frame} text="60000" onEdit={vi.fn()} onReset={vi.fn()} />)
    expect(screen.getByLabelText('Command timeout')).toHaveProperty('value', '60000')

    rerender(<ValueField {...frame} text="9000" onEdit={vi.fn()} onReset={vi.fn()} />)

    expect(screen.getByLabelText('Command timeout')).toHaveProperty('value', '9000')
  })

  it('offers the reset only while an override would stand', () => {
    const onReset = vi.fn()
    const { rerender } = render(<ValueField {...frame} text="9000" onEdit={vi.fn()} onReset={onReset} />)
    expect(screen.queryByRole('button', { name: 'Reset to default' })).toBeNull()

    rerender(<ValueField {...frame} overridden text="9000" onEdit={vi.fn()} onReset={onReset} />)
    fireEvent.click(screen.getByRole('button', { name: 'Reset to default' }))

    expect(screen.getByText('Overridden')).toBeTruthy()
    expect(onReset).toHaveBeenCalledOnce()
  })

  it('replaces the hint with the reason an invalid draft cannot be saved', () => {
    render(<ValueField {...frame} invalid text="soon" onEdit={vi.fn()} onReset={vi.fn()} />)

    expect(screen.getByText('Enter a number.')).toBeTruthy()
    expect(screen.queryByText('How long one command may run.')).toBeNull()
    expect(screen.getByLabelText('Command timeout').getAttribute('aria-invalid')).toBe('true')
  })

  it('hints a numeric keypad and renders a placeholder when asked', () => {
    render(
      <ValueField
        {...frame}
        numeric
        placeholder="https://api.deepseek.com"
        text=""
        onEdit={vi.fn()}
        onReset={vi.fn()}
      />,
    )
    const input = screen.getByLabelText('Command timeout')

    expect(input.getAttribute('inputmode')).toBe('numeric')
    expect(input).toHaveProperty('placeholder', 'https://api.deepseek.com')
  })

  it('disables the control and its reset while the document is read-only', () => {
    render(<ValueField {...frame} disabled overridden text="9000" onEdit={vi.fn()} onReset={vi.fn()} />)

    expect(screen.getByLabelText('Command timeout')).toHaveProperty('disabled', true)
    expect(screen.getByRole('button', { name: 'Reset to default' })).toHaveProperty('disabled', true)
  })
})

describe('SelectField', () => {
  it('renders staged options and reports selection without writing', () => {
    const onEdit = vi.fn()
    render(
      <SelectField
        {...frame}
        text="exa"
        options={[
          { value: 'deepseek-search-api', label: 'DeepSeek' },
          { value: 'exa', label: 'Exa' },
          { value: 'perplexity', label: 'Perplexity' },
        ]}
        onEdit={onEdit}
        onReset={vi.fn()}
      />,
    )

    const select = screen.getByLabelText('Command timeout')
    expect(select).toHaveProperty('value', 'exa')
    expect(screen.getAllByRole('option')).toHaveLength(3)

    fireEvent.change(select, { target: { value: 'perplexity' } })

    expect(onEdit).toHaveBeenCalledWith('perplexity')
  })

  it('renders grouped options under one optgroup each after the ungrouped ones and reports their selection', () => {
    const onEdit = vi.fn()
    render(
      <SelectField
        {...frame}
        text=""
        options={[{ value: '', label: 'Follow' }]}
        groups={[
          { id: 'a', label: 'Provider A', options: [{ value: 'a1', label: 'One' }] },
          { id: 'b', label: 'Provider B', options: [{ value: 'b1', label: 'Uno' }, { value: 'b2', label: 'Dos' }] },
        ]}
        onEdit={onEdit}
        onReset={vi.fn()}
      />,
    )

    const select = screen.getByLabelText('Command timeout')
    expect(Array.from(select.querySelectorAll('optgroup'), group => [group.label, group.querySelectorAll('option').length]))
      .toEqual([['Provider A', 1], ['Provider B', 2]])
    expect(Array.from(select.querySelectorAll('option'), option => option.textContent)).toEqual(['Follow', 'One', 'Uno', 'Dos'])
    expect(select.querySelector('optgroup')?.previousElementSibling).toBe(screen.getByRole('option', { name: 'Follow' }))

    fireEvent.change(select, { target: { value: 'b2' } })

    expect(onEdit).toHaveBeenCalledWith('b2')
  })

  it('offers the staged reset and respects read-only state', () => {
    const onReset = vi.fn()
    render(
      <SelectField
        {...frame}
        disabled
        overridden
        text="exa"
        options={[{ value: 'exa', label: 'Exa' }]}
        onEdit={vi.fn()}
        onReset={onReset}
      />,
    )

    expect(screen.getByLabelText('Command timeout')).toHaveProperty('disabled', true)
    expect(screen.getByRole('button', { name: 'Reset to default' })).toHaveProperty('disabled', true)
  })

  it('marks an invalid staged option and explains why it cannot be saved', () => {
    render(
      <SelectField
        {...frame}
        invalid
        text="other"
        options={[{ value: 'exa', label: 'Exa' }]}
        onEdit={vi.fn()}
        onReset={vi.fn()}
      />,
    )

    expect(screen.getByLabelText('Command timeout').getAttribute('aria-invalid')).toBe('true')
    expect(screen.getByText('Enter a number.')).toBeTruthy()
  })
})

describe('SecretField', () => {
  const secret = {
    id: 'key',
    label: 'API key',
    hint: 'Stored outside the settings file.',
    disabled: false,
  }

  it('stages the draft and never renders it', () => {
    const onEdit = vi.fn()
    render(
      <SecretField
        {...secret}
        text=""
        configured={false}
        stateLabel="No key is configured."
        onEdit={onEdit}
      />,
    )
    const input = screen.getByLabelText('API key')

    fireEvent.change(input, { target: { value: 'ds-secret' } })

    expect(onEdit).toHaveBeenCalledWith('ds-secret')
    expect(input).toHaveProperty('type', 'password')
  })

  it('reports the configured state the Host holds', () => {
    const { rerender } = render(
      <SecretField
        {...secret}
        text=""
        configured={false}
        stateLabel="No key is configured."
        onEdit={vi.fn()}
      />,
    )
    expect(screen.getByText('No key is configured.')).toBeTruthy()

    rerender(
      <SecretField
        {...secret}
        text="ds-secret"
        configured
        stateLabel="A key is configured."
        onEdit={vi.fn()}
      />,
    )

    expect(screen.getByText('A key is configured.')).toBeTruthy()
    expect(screen.getByLabelText('API key')).toHaveProperty('value', 'ds-secret')
  })

  it('disables the control when it is told to', () => {
    render(
      <SecretField
        {...secret}
        disabled
        text=""
        configured
        stateLabel="A key is configured."
        onEdit={vi.fn()}
      />,
    )

    expect(screen.getByLabelText('API key')).toHaveProperty('disabled', true)
  })
})
