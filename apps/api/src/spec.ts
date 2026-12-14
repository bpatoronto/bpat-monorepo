import { readFileSync } from 'node:fs'
import { parse } from 'yaml'

/* eslint-disable @typescript-eslint/no-explicit-any */
export type Spec = any
export type Operation = any

export const specText = readFileSync(new URL('../openapi.yaml', import.meta.url), 'utf8')
export const spec: Spec = parse(specText)

export type Route = {
  operationId: string
  method: 'get' | 'post' | 'put' | 'patch' | 'delete'
  /** As written in the spec, e.g. /v1/posts/{postId} */
  path: string
  /** For Hono, e.g. /v1/posts/:postId */
  honoPath: string
  /** Literal text after a path parameter, e.g. ".mvt" in {y}.mvt, keyed by parameter name. */
  suffixes: Record<string, string>
  operation: Operation
  /** Path-level and operation-level parameters, with $refs resolved. */
  parameters: any[]
}

const METHODS = ['get', 'post', 'put', 'patch', 'delete'] as const

/** Follows a local $ref like '#/components/parameters/limit'. */
export function resolve(node: any): any {
  if (!node || typeof node !== 'object' || typeof node.$ref !== 'string') return node
  const parts = node.$ref.replace(/^#\//, '').split('/').map((p: string) => p.replace(/~1/g, '/').replace(/~0/g, '~'))
  return resolve(parts.reduce((acc: any, key: string) => acc?.[key], spec))
}

export function routes(): Route[] {
  const out: Route[] = []
  for (const [path, item] of Object.entries<any>(spec.paths)) {
    for (const method of METHODS) {
      const operation = item[method]
      if (!operation) continue
      const suffixes: Record<string, string> = {}
      const honoPath = path
        .split('/')
        .map((segment) => {
          const m = segment.match(/^\{(\w+)\}(.*)$/)
          if (!m) return segment
          const [, name, suffix] = m
          if (!suffix) return `:${name}`
          suffixes[name] = suffix
          return `:${name}{[^/]+${suffix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}}`
        })
        .join('/')
      const parameters = [...(item.parameters ?? []), ...(operation.parameters ?? [])].map(resolve)
      out.push({ operationId: operation.operationId, method, path, honoPath, suffixes, operation, parameters })
    }
  }
  // Fixed paths before ones with parameters, so /v1/reports/sync isn't read as a report id.
  const paramCount = (r: Route) => (r.path.match(/\{/g) ?? []).length
  return out.sort((a, b) => paramCount(a) - paramCount(b))
}
