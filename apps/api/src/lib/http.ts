/** An error the API sends back as { "error": { code, message, fields } }. */
export class ApiError extends Error {
  status: number
  code: string
  fields?: Record<string, string>
  headers?: Record<string, string>

  constructor(status: number, code: string, message: string, fields?: Record<string, string>, headers?: Record<string, string>) {
    super(message)
    this.status = status
    this.code = code
    this.fields = fields
    this.headers = headers
  }
}

export const badRequest = (message: string, fields?: Record<string, string>) =>
  new ApiError(400, 'invalid_request', message, fields)
export const unauthorized = () => new ApiError(401, 'unauthorized', 'Sign in to do this.')
export const forbidden = (message: string) => new ApiError(403, 'forbidden', message)
export const notFound = (what: string) => new ApiError(404, 'not_found', `${what} not found.`)
export const conflict = (message: string, code = 'conflict') => new ApiError(409, code, message)
export const tooManyRequests = (retryAfterSeconds: number) =>
  new ApiError(429, 'rate_limited', 'Too many requests. Try again later.', undefined, {
    'Retry-After': String(retryAfterSeconds),
  })

/** What a handler returns. `raw` is for non-JSON bodies like CSV and map tiles. */
export type Result = {
  status: number
  body?: unknown
  raw?: Uint8Array | string
  headers?: Record<string, string>
}

export const ok = (body: unknown, headers?: Record<string, string>): Result => ({ status: 200, body, headers })
export const created = (body: unknown): Result => ({ status: 201, body })
export const accepted = (body: unknown): Result => ({ status: 202, body })
export const noContent = (): Result => ({ status: 204 })
