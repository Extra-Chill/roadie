import { randomBytes } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'
import { DefaultRestOptions, SnowflakeUtil, type REST, type RESTOptions } from 'discord.js'

const messageRoute = /\/channels\/\d+\/messages$/
const callbackRoute = /\/interactions\/(\d+)\/[^/]+\/callback$/
const retryDelaysMs = [150, 350, 750, 1_500]
const transientCodes = new Set([
  'ECONNRESET', 'ECONNREFUSED', 'EPIPE', 'ETIMEDOUT', 'EAI_AGAIN',
  'UND_ERR_SOCKET', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT',
])

function isTransientConnectionError(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  // Node fetch wraps transport errors in a TypeError with a cause.
  const cause = error.cause instanceof Error ? error.cause : error
  return 'code' in cause && typeof cause.code === 'string' && transientCodes.has(cause.code)
}

function hasEnforcedNonce(body: unknown): boolean {
  const json = body instanceof FormData ? body.get('payload_json') : body
  if (typeof json !== 'string') return false
  try {
    const payload = JSON.parse(json)
    return payload?.enforce_nonce === true
      && (typeof payload.nonce === 'string' || typeof payload.nonce === 'number')
  } catch {
    return false
  }
}

const makeRequest: RESTOptions['makeRequest'] = async (url, init) => {
  const path = new URL(url).pathname
  const callbackId = callbackRoute.exec(path)?.[1]
  if (callbackId) {
    // No replay or backoff for initial interaction acknowledgements. Time
    // already spent in Roadie or in the REST queue counts against the deadline.
    const remaining = SnowflakeUtil.timestampFrom(callbackId) + 3_000 - Date.now()
    if (remaining <= 0) throw new DOMException('Discord interaction callback deadline elapsed', 'TimeoutError')
    const deadline = AbortSignal.timeout(Math.min(3_000, remaining))
    const signal = init.signal ? AbortSignal.any([init.signal, deadline]) : deadline
    return DefaultRestOptions.makeRequest(url, { ...init, signal })
  }

  const replayableBody = init.body == null || typeof init.body === 'string' || init.body instanceof FormData
  const safeMethod = ['GET', 'HEAD', 'PUT', 'DELETE'].includes(init.method ?? '')
  const safeMessage = init.method === 'POST' && messageRoute.test(path) && hasEnforcedNonce(init.body)
  if (!replayableBody || (!safeMethod && !safeMessage)) {
    return DefaultRestOptions.makeRequest(url, init)
  }

  const signal = init.signal ?? undefined
  for (let attempt = 0; ; attempt++) {
    const delay = retryDelaysMs[attempt]
    signal?.throwIfAborted()
    try {
      const response = await DefaultRestOptions.makeRequest(url, init)
      if (delay === undefined || response.status < 500 || response.status >= 600) return response
      // Release discarded responses before waiting, for both the Node and
      // fetch transports supported by discord.js.
      if (response.body && 'destroy' in response.body) {
        // Undici emits AbortError when an unread response body is destroyed.
        response.body.once('error', () => {}).destroy()
      } else {
        void response.body?.cancel().catch(() => {})
      }
    } catch (error) {
      if (delay === undefined || signal?.aborted || !isTransientConnectionError(error)) throw error
    }
    await sleep(delay, undefined, { signal })
  }
}

// @discordjs/rest still owns its queue, errors and 429 handling. Let the
// transport hook replace (not multiply) its immediate 5xx/network retries.
export const discordRestRetryOptions = { retries: 0, makeRequest }

export function installDiscordMessageNonces(rest: REST): void {
  const queueRequest = rest.queueRequest.bind(rest)
  // Prepare once, before the SDK serializes JSON or builds multipart data.
  // The same nonce survives transport retries and the library's 429 retries.
  rest.queueRequest = (request) => {
    if (request.method === 'POST' && messageRoute.test(request.fullRoute)
      && !request.passThroughBody && !request.appendToFormData
      && (request.body == null || (typeof request.body === 'object'
        && Object.getPrototypeOf(request.body) === Object.prototype))) {
      const body = request.body as { nonce?: string | number } | undefined
      return queueRequest({
        ...request,
        body: { ...body, nonce: body?.nonce ?? randomBytes(12).toString('hex'), enforce_nonce: true },
      })
    }
    return queueRequest(request)
  }
}
