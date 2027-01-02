/**
 * XP-UAT-FINAL-01 · the matching question without a mouse.
 *
 * Dragging needs a pointer. The menus that replace it were hidden on a computer, had
 * no name for a screen reader on a phone, and the spoken instructions were in English.
 */
import { useState } from 'react'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import DragMatchQuestion from '@/components/quiz/DragMatchQuestion'

const options = {
  categories: [{ id: 'c1', label: 'Accueil' }, { id: 'c2', label: 'Suivi' }],
  items: [{ id: 'i1', label: 'Saluer le client' }, { id: 'i2', label: 'Rappeler le lendemain' }],
}
function Question({ submitted = false, start = {} }: { submitted?: boolean; start?: Record<string, string> }) {
  const [placements, set] = useState<Record<string, string>>(start)
  return <><DragMatchQuestion questionId="q1" options={options} placements={placements} onPlacementsChange={set} submitted={submitted} correctPlacements={submitted ? { i1: 'c1', i2: 'c2' } : undefined} /><output>{JSON.stringify(placements)}</output></>
}
afterEach(cleanup)

describe('matching question', () => {
  it('each element has a menu that names it, and the menus alone give the answer', () => {
    render(<Question />)
    fireEvent.change(screen.getByRole('combobox', { name: 'Catégorie pour « Saluer le client »' }), { target: { value: 'c1' } })
    fireEvent.change(screen.getByRole('combobox', { name: 'Catégorie pour « Rappeler le lendemain »' }), { target: { value: 'c2' } })
    expect(document.querySelector('output')!.textContent).toBe('{"i1":"c1","i2":"c2"}')
    fireEvent.change(screen.getByRole('combobox', { name: 'Catégorie pour « Saluer le client »' }), { target: { value: '' } })
    expect(document.querySelector('output')!.textContent).toBe('{"i2":"c2"}')
  })

  it('on a computer the menus are there for the keyboard, not removed from the page', () => {
    render(<Question />)
    const box = screen.getAllByRole('combobox')[0].parentElement!.parentElement!
    expect(box.className).not.toMatch(/\bsm:hidden\b/)
    expect(box.className).toMatch(/sm:sr-only/)
    expect(box.className).toMatch(/sm:focus-within:not-sr-only/)
  })

  it('the keyboard does not stop on an element it cannot move', () => {
    render(<Question />)
    for (const label of ['Saluer le client', 'Rappeler le lendemain']) {
      expect(screen.getAllByText(label)[0].closest('[aria-roledescription]')!.getAttribute('tabindex')).toBe('-1')
    }
  })

  it('what a screen reader says is in French', () => {
    render(<Question />)
    expect(document.body.textContent).toContain('Pour répondre au clavier, utilisez les menus')
    expect(document.body.innerHTML).not.toMatch(/draggable|pick up|space bar/i)
  })

  it('once sent: no more menu, and right or wrong is said in words', () => {
    render(<Question submitted start={{ i1: 'c1', i2: 'c1' }} />)
    expect(screen.queryAllByRole('combobox')).toHaveLength(0)
    expect(screen.getByText('Saluer le client').parentElement!.textContent).toBe('Saluer le client✓ Bonne réponse')
    expect(screen.getAllByText('Rappeler le lendemain')[0].parentElement!.textContent).toBe('Rappeler le lendemain✗ Votre réponse, incorrecte')
  })
})
