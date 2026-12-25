// @vitest-environment node
/**
 * Certificate PDFs must render in the production runtime.
 *
 * In production, Next keeps @react-pdf/renderer out of the server bundle (it is
 * on Next's built-in list of server externals), so the renderer loads `react`
 * from node_modules. Route handlers create their elements with the React that
 * Next bundles for the App Router. While the two differ, handing the route's
 * elements straight to the renderer fails with React error #31, and no
 * certificate PDF could be produced.
 *
 * The unit-test runtime has a single React, so a plain render here never saw
 * the problem. These tests rebuild the certificate with Next's bundled React,
 * as production does, and require it to render through lib/pdf/render.ts.
 */
import { describe, it, expect, vi } from 'vitest'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { createElement as nodeCreateElement, version as nodeReactVersion } from 'react'
import { renderToBuffer } from '@react-pdf/renderer'

vi.mock('server-only', () => ({}))

// The React that Next bundles for the App Router (route handlers use its server build;
// both builds produce the same element shape).
const appReact = require('next/dist/compiled/react') as {
  createElement: (_type: unknown, _props: Record<string, unknown> | null) => unknown
  version: string
}

const props = {
  learnerName: 'Synthetic Learner',
  courseTitle: 'Synthetic Course',
  certNumber:  'XPC-2026-000000',
  issuedAt:    '2026-12-22T12:00:00Z',
  verifyUrl:   'https://example.test/verify-certificate/00000000-0000-0000-0000-000000000000',
  logo:        null,
  signature:   null,
}

type Node = { $$typeof: symbol; type: unknown; key: string | null; props: Record<string, unknown> }
const isNode = (n: unknown): n is Node => typeof n === 'object' && n !== null && '$$typeof' in n && 'props' in n

/** Re-creates a tree with the App Router's React, keeping component types unexpanded, as a route handler would hold it. */
function asAppRouterTree(n: unknown): unknown {
  if (Array.isArray(n)) return n.map(asAppRouterTree)
  if (!isNode(n)) return n
  const { children, ...rest } = n.props
  const p: Record<string, unknown> = { ...rest }
  if (n.key !== null) p.key = n.key
  if (children !== undefined) p.children = asAppRouterTree(children)
  return appReact.createElement(n.type, p)
}

const pageCount = (pdf: Buffer) => Number((pdf.toString('latin1').match(/\/Type\s*\/Pages[\s\S]{0,200}?\/Count\s*(\d+)/) ?? [])[1] ?? 0)
const major = (v: string) => Number(v.split('.')[0])
// Rendering a PDF takes well under a second alone; the full suite runs many files at once.
const RENDER_TIMEOUT = 30_000

async function appRouterCertificate() {
  const { CertificatePDFDocument } = await import('@/lib/pdf/CertificatePDF')
  return asAppRouterTree(nodeCreateElement(CertificatePDFDocument, props))
}

describe('certificate PDF · the renderer and the route do not share a React', () => {
  it('the renderer\'s React is resolved from the renderer itself', async () => {
    const { rendererReact } = await import('@/lib/pdf/render')
    const host = rendererReact()
    expect(typeof host.createElement).toBe('function')
    expect(host.version).toBe(nodeReactVersion)
    expect(rendererReact()).toBe(host) // resolved once
  })

  it.skipIf(major(appReact.version) === major(nodeReactVersion))(
    'handing the App Router\'s elements straight to the renderer fails with React #31 (the production defect)',
    async () => {
      const tree = await appRouterCertificate()
      await expect(renderToBuffer(tree as never)).rejects.toThrow(/#31|Objects are not valid as a React child/)
    },
    RENDER_TIMEOUT,
  )

  it('the same tree, rebuilt for the renderer, renders the certificate', async () => {
    const { toRendererTree } = await import('@/lib/pdf/render')
    const pdf = await renderToBuffer(toRendererTree(await appRouterCertificate()) as never)
    expect(pdf.subarray(0, 5).toString()).toBe('%PDF-')
    expect(pdf.length).toBeGreaterThan(5_000)
  }, RENDER_TIMEOUT)

  it('renderCertificatePdf gives the same document as a single-React render', async () => {
    const { renderCertificatePdf } = await import('@/lib/pdf/render')
    const { CertificatePDFDocument } = await import('@/lib/pdf/CertificatePDF')
    const viaHelper = await renderCertificatePdf(props)
    const direct = await renderToBuffer(nodeCreateElement(CertificatePDFDocument, props) as never)
    expect(viaHelper.subarray(0, 5).toString()).toBe('%PDF-')
    expect(pageCount(viaHelper)).toBe(pageCount(direct))
    expect(Math.abs(viaHelper.length - direct.length)).toBeLessThan(200) // creation dates only
  }, RENDER_TIMEOUT)
})

describe('certificate PDF · layout', () => {
  const longName = 'Marie-Antoinette Ndèye Fatou '.repeat(4).slice(0, 100)
  const longTitle = 'Gérer les réclamations et les situations difficiles avec les clients mécontents au téléphone et par écrit'
  const image = readFileSync(join(process.cwd(), 'public/brand/xp-client-academy-logo.png'))

  it.each([
    ['as issued today', { logo: image }],
    ['with no logo file', {}],
    ['the longest name, a long title, a logo and a scanned signature', { learnerName: longName, courseTitle: longTitle, logo: image, signature: image }],
  ])('%s: everything holds on one page', async (_label, over) => {
    const { renderCertificatePdf } = await import('@/lib/pdf/render')
    expect(pageCount(await renderCertificatePdf({ ...props, verifyUrl: 'https://www.xpclient-academy.com/verify-certificate/00000000-0000-0000-0000-000000000000', ...over }))).toBe(1)
  }, RENDER_TIMEOUT)
})

describe('certificate PDF · toRendererTree', () => {
  it('expands components, keeps host types, keys and plain children', async () => {
    const { toRendererTree } = await import('@/lib/pdf/render')
    const created: { type: unknown; props: Record<string, unknown> }[] = []
    const host = { version: 'test', createElement: (type: unknown, p: Record<string, unknown> | null) => { const e = { type, props: p ?? {} }; created.push(e); return e } }
    const Inner = ({ label }: { label: string }) => appReact.createElement('TEXT', { children: label })
    const tree = appReact.createElement('VIEW', { style: { a: 1 }, children: [
      appReact.createElement(Inner, { key: 'k1', label: 'one' }),
      'two',
      null,
    ] })
    const out = toRendererTree(tree, host) as { type: unknown; props: Record<string, unknown> }
    expect(out.type).toBe('VIEW')
    expect(out.props.style).toEqual({ a: 1 })
    const kids = out.props.children as unknown[]
    expect((kids[0] as { type: unknown }).type).toBe('TEXT')       // component expanded
    expect((kids[0] as { props: { children: unknown } }).props.children).toBe('one')
    expect(kids[1]).toBe('two')
    expect(kids[2]).toBeNull()
    expect(created.map(c => c.type)).toEqual(['TEXT', 'VIEW'])
  })
})

describe('certificate PDF · every route renders through the helper', () => {
  const routes = ['app/api/certificates/[id]/pdf/route.ts', 'app/api/certificates/[id]/download/route.ts']

  it.each(routes)('%s uses renderCertificatePdf, not renderToBuffer', (file) => {
    const src = readFileSync(join(process.cwd(), file), 'utf8')
    expect(src).toMatch(/import \{ renderCertificatePdf \} from '@\/lib\/pdf\/render'/)
    expect(src).not.toMatch(/renderToBuffer/)
  })

  it('no file under app/ calls renderToBuffer directly', () => {
    const offenders: string[] = []
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        const p = join(dir, name)
        if (statSync(p).isDirectory()) walk(p)
        else if (/\.(ts|tsx)$/.test(name) && /renderToBuffer/.test(readFileSync(p, 'utf8'))) offenders.push(p)
      }
    }
    walk(join(process.cwd(), 'app'))
    expect(offenders).toEqual([])
  })
})
