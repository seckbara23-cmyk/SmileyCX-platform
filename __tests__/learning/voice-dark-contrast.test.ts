/**
 * The voice pages sit on the dark lesson ground, where the navy of the charter
 * is 1.2:1: a heading, a dot or an outline in navy is not there for the learner.
 */
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'

const DIR = join(__dirname, '../../components/ai')

describe('colours on the voice pages', () => {
  const files = readdirSync(DIR).filter(f => f.endsWith('.tsx'))
  it('covers the voice components', () => expect(files.length).toBeGreaterThan(8))
  it.each(files)('%s: navy only as the ground of a white label', f => {
    const src = readFileSync(join(DIR, f), 'utf8')
    expect(src).not.toMatch(/(text|border|ring)-primary/)
    for (const [line] of src.matchAll(/[^\n]*\bbg-primary\b[^\n]*/g)) expect(line).toMatch(/bg-primary text-white/)
  })
})
