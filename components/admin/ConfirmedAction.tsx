'use client'
import type { ReactNode } from 'react'

/**
 * A button for something that cannot be undone: it asks first, naming what
 * will be lost, and sends the server action only on "OK". The action keeps
 * every check of its own; this only stops an accidental click.
 */
export default function ConfirmedAction({ action, name, value, question, className, children }: {
  action: (_data: FormData) => void | Promise<void>
  name: string
  value: string
  question: string
  className?: string
  children: ReactNode
}) {
  return (
    <form action={action} onSubmit={e => { if (!window.confirm(question)) e.preventDefault() }}>
      <input type="hidden" name={name} value={value} />
      <button type="submit" className={className}>{children}</button>
    </form>
  )
}
