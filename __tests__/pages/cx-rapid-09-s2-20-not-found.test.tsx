/**
 * CX-RAPID-09 S2-20 — an unknown address shows a French 404 with the site's
 * menu and a way home, not Next's English « 404 This page could not be found. ».
 */
import { describe, it, expect, vi } from 'vitest'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { renderToStaticMarkup } from 'react-dom/server'
import type { ReactElement } from 'react'

vi.mock('@/components/layout/Header', () => ({ default: () => <header data-testid="site-header">menu</header> }))
vi.mock('@/components/layout/Footer', () => ({ default: () => <footer data-testid="site-footer">pied</footer> }))

describe('S2-20 · the site 404', () => {
  it('is the root not-found boundary, so every unknown address reaches it', () => {
    expect(existsSync(join(process.cwd(), 'app/not-found.tsx'))).toBe(true)
  })

  it('renders the site header and footer around a French message', async () => {
    const { default: NotFound } = await import('@/app/not-found')
    const html = renderToStaticMarkup(NotFound() as ReactElement)
    expect(html).toContain('data-testid="site-header"')
    expect(html).toContain('data-testid="site-footer"')
    expect(html).toContain('Cette page est introuvable')
    expect(html).not.toMatch(/could not be found|Page not found|Go back/i)
  })

  it('offers « Retour à l’accueil » to / and the catalogue', async () => {
    const { default: NotFound } = await import('@/app/not-found')
    const html = renderToStaticMarkup(NotFound() as ReactElement)
    expect(html).toMatch(/<a [^>]*href="\/"[^>]*>Retour à l(&#x27;|')accueil<\/a>/)
    expect(html).toContain('href="/courses"')
  })

  it('has a French title and is kept out of search results', async () => {
    const { metadata } = await import('@/app/not-found')
    expect(metadata.title).toBe('Page introuvable')
    expect(metadata.robots).toEqual({ index: false })
  })
})
