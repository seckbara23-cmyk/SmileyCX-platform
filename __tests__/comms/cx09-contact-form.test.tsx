// @vitest-environment jsdom
/**
 * CX-RAPID-09 · ADM-17 — the form shows quote fields, sends once, and says « envoyé » only when it was.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react'

const h = vi.hoisted(() => ({
  calls: [] as FormData[],
  result: { ok: true } as { ok: true } | { ok: false; error: string; fieldErrors?: Record<string, string> },
  gate: null as null | Promise<void>,
}))
vi.mock('@/app/(public)/contact/actions', () => ({
  sendContactMessage: async (fd: FormData) => {
    h.calls.push(fd)
    if (h.gate) await h.gate
    return h.result
  },
}))

import ContactForm from '@/app/(public)/contact/ContactForm'

beforeEach(() => { h.calls = []; h.result = { ok: true }; h.gate = null })

const fill = (label: RegExp, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } })

describe('ADM-17 · the quote form is first-class', () => {
  it('« Demander un devis » opens the quote form with its four fields', () => {
    render(<ContactForm initialKind="quote" offer="pack-entreprises" />)
    for (const l of [/^Entreprise/, /Nombre de collaborateurs ou de licences/, /^Téléphone/, /Formations souhaitées/, /Nom du contact/]) {
      expect(screen.getByLabelText(l)).toBeInTheDocument()
    }
    expect(screen.queryByLabelText(/^Sujet/)).toBeNull()
    expect(screen.getByRole('button', { name: /Envoyer la demande de devis/ })).toBeInTheDocument()
  })

  it('a question form hides the quote fields, and choosing « devis » shows them', () => {
    render(<ContactForm />)
    expect(screen.queryByLabelText(/^Entreprise/)).toBeNull()
    expect(screen.getByLabelText(/^Sujet/)).toBeInTheDocument()
    fireEvent.click(screen.getByLabelText(/Un devis pour mon entreprise/))
    expect(screen.getByLabelText(/^Entreprise/)).toBeInTheDocument()
  })

  it('sends the kind, the offer and how long the form was open; the honeypot stays empty', async () => {
    render(<ContactForm initialKind="quote" offer="pack-entreprises" />)
    fill(/^Entreprise/, 'Banque Exemple'); fill(/Nombre de collaborateurs/, '45'); fill(/Nom du contact/, 'Moussa Sow')
    fill(/Adresse e-mail/, 'moussa@entreprise.test'); fill(/^Téléphone/, '+221 77 123 45 67'); fill(/Formations souhaitées/, 'C1-F1')
    fireEvent.submit(screen.getByRole('button', { name: /Envoyer/ }).closest('form')!)
    await waitFor(() => expect(h.calls).toHaveLength(1))
    const fd = h.calls[0]
    expect(fd.get('kind')).toBe('quote')
    expect(fd.get('offer')).toBe('pack-entreprises')
    expect(fd.get('company')).toBe('Banque Exemple')
    expect(Number(fd.get('form_elapsed_ms'))).toBeGreaterThanOrEqual(0)
    expect(fd.get('website_confirm')).toBe('')
    expect(await screen.findByText('Demande de devis envoyée !')).toBeInTheDocument()
  })
})

describe('ADM-17 · no false success', () => {
  it('shows the error, and no success, when the action says it was not sent', async () => {
    h.result = { ok: false, error: 'Votre message n’a pas pu être envoyé. Réessayez dans quelques minutes.' }
    render(<ContactForm />)
    fireEvent.submit(screen.getByRole('button', { name: /Envoyer le message/ }).closest('form')!)
    expect(await screen.findByRole('alert')).toHaveTextContent('n’a pas pu être envoyé')
    expect(screen.queryByText('Message envoyé !')).toBeNull()
  })

  it('shows a field error beside its field', async () => {
    h.result = { ok: false, error: 'Veuillez corriger les champs indiqués.', fieldErrors: { email: 'Adresse e-mail invalide.' } }
    render(<ContactForm />)
    fireEvent.submit(screen.getByRole('button', { name: /Envoyer le message/ }).closest('form')!)
    expect(await screen.findByText('Adresse e-mail invalide.')).toBeInTheDocument()
    expect(screen.getByLabelText(/Adresse e-mail/)).toHaveAttribute('aria-invalid', 'true')
  })

  it('a double submit calls the action once', async () => {
    let release!: () => void
    h.gate = new Promise<void>(r => { release = r })
    render(<ContactForm />)
    const form = screen.getByRole('button', { name: /Envoyer le message/ }).closest('form')!
    fireEvent.submit(form)
    fireEvent.submit(form)
    await act(async () => { release() })
    await screen.findByText('Message envoyé !')
    expect(h.calls).toHaveLength(1)
  })
})
