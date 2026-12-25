import { join } from 'node:path'
import type { ReactElement } from 'react'
import { renderToBuffer } from '@react-pdf/renderer'
import { CertificatePDFDocument } from '@/lib/pdf/CertificatePDF'

/**
 * Renders a certificate PDF. Every route that produces a certificate PDF goes
 * through here, never through `renderToBuffer` directly.
 *
 * WHY: Next.js keeps `@react-pdf/renderer` out of the server bundle (it is on
 * Next's built-in list of server externals), so at runtime the renderer loads
 * `react` from node_modules. Route handlers, however, create elements with the
 * React that Next bundles for the App Router, a different major version. The
 * renderer does not recognise those elements and fails every certificate with
 * React error #31. Bundling the renderer instead does not help: the bundled
 * copy would get the server-components build of React, which lacks the
 * internals a reconciler needs.
 *
 * So the element tree handed to the renderer is rebuilt with the renderer's
 * own React, resolved from the renderer's location exactly as it resolves it.
 * The PDF components are plain functions without hooks, which keeps that safe:
 * each component is called once here and its output is rebuilt.
 */

type AnyElement = { $$typeof: symbol; type: unknown; key: string | null; props: Record<string, unknown> }
type HostReact = { createElement: (_type: unknown, _props: Record<string, unknown> | null) => unknown; version: string }

let host: HostReact | null = null

/** The `react` instance @react-pdf/renderer itself loads at runtime. */
export function rendererReact(): HostReact {
  if (host) return host
  // Obtained at runtime: the bundler rewrites a statically imported
  // `createRequire(...)` call (to `void 0` when it cannot evaluate the argument).
  const { createRequire } = process.getBuiltinModule('node:module')
  const fromApp = createRequire(join(process.cwd(), 'package.json'))
  const fromRenderer = createRequire(fromApp.resolve('@react-pdf/renderer'))
  host = fromRenderer('react') as HostReact
  return host
}

const isElement = (node: unknown): node is AnyElement =>
  typeof node === 'object' && node !== null && '$$typeof' in node && 'type' in node && 'props' in node

/**
 * Rebuilds a tree created by any React with `react` (the renderer's React).
 * Function components are expanded (called with their props); host types
 * (react-pdf primitives) and fragments keep their type; keys are kept.
 */
export function toRendererTree(node: unknown, react: HostReact = rendererReact()): unknown {
  if (Array.isArray(node)) return node.map(n => toRendererTree(n, react))
  if (!isElement(node)) return node
  const { children, ...rest } = node.props ?? {}
  if (typeof node.type === 'function') {
    const component = node.type as (_props: Record<string, unknown>) => unknown
    return toRendererTree(component(node.props), react)
  }
  const props: Record<string, unknown> = { ...rest }
  if (node.key !== null && node.key !== undefined) props.key = node.key
  if (children !== undefined) props.children = toRendererTree(children, react)
  return react.createElement(node.type, props)
}

export type CertificatePdfProps = Parameters<typeof CertificatePDFDocument>[0]

export async function renderCertificatePdf(props: CertificatePdfProps): Promise<Buffer> {
  const tree = toRendererTree(CertificatePDFDocument(props)) as ReactElement
  return renderToBuffer(tree as Parameters<typeof renderToBuffer>[0])
}
