import { randomBytes } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'
import { DefaultRestOptions, type REST, type RESTOptions } from 'discord.js'

const messageRoute = /\/channels\/\d+\/messages$/
const callbackRoute = /\/interactions\/\d+\/[^/]+\/callback$/
// 8.5s of cumulative waits for replay-safe requests.
const retryDelaysMs = [150, 350, 750, 1_500, 2_500, 3_250]
const immediateRetryDelaysMs = Array<number>(DefaultRestOptions.retries).fill(0)
const transientCodes = new Set([
  'ECONNRESET', 'ECONNREFUSED', 'EPIPE', 'ETIMEDOUT', 'EAI_AGAIN',
  'UND_ERR_SOCKET', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT',
])

function isRetryableConnectionError(error: unknown, safeToReplay: boolean): boolean {
  if (!(error instanceof Error)) return false
  // Match @discordjs/rest's existing immediate retry policy for unsafe routes.
  if (error.name === 'AbortError' || ('code' in error && error.code === 'ECONNRESET')
    || error.message.includes('ECONNRESET')) return true
  if (!safeToReplay) return false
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

async function requestWithRetries(
  url: string,
  init: Parameters<RESTOptions['makeRequest']>[1],
  attemptTimeoutMs: number,
) {
  const path = new URL(url).pathname
  const callback = callbackRoute.test(path)
  const replayableBody = init.body == null || typeof init.body === 'string' || init.body instanceof FormData
  const safeMethod = ['GET', 'HEAD', 'PUT', 'DELETE', 'PATCH'].includes(init.method ?? '')
  const safeMessage = init.method === 'POST' && messageRoute.test(path) && hasEnforcedNonce(init.body)
  const safeToReplay = !callback && replayableBody && (safeMethod || safeMessage)
  const delays = safeToReplay ? retryDelaysMs : immediateRetryDelaysMs

  let signal = init.signal ?? undefined
  if (callback) {
    // Send immediately and let Discord judge the interaction's age. Locally
    // cap the whole transport attempt window without comparing wall clocks.
    const deadline = AbortSignal.timeout(3_000)
    signal = signal ? AbortSignal.any([signal, deadline]) : deadline
  }
  // Timeouts consume the same attempt budget as 5xx/connection failures,
  // and never get more retries than the SDK gave them by default.
  let timeoutRetries = 0
  for (let attempt = 0; ; attempt++) {
    const delay = delays[attempt]
    signal?.throwIfAborted()
    const deadline = new AbortController()
    const attemptSignal = signal ? AbortSignal.any([signal, deadline.signal]) : deadline.signal
    const timer = setTimeout(() => deadline.abort(), attemptTimeoutMs)
    try {
      const response = await DefaultRestOptions.makeRequest(url, { ...init, signal: attemptSignal })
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
      if (delay === undefined || signal?.aborted) throw error
      if (deadline.signal.aborted) {
        if (timeoutRetries >= DefaultRestOptions.retries) throw error
        timeoutRetries++
      } else if (!isRetryableConnectionError(error, safeToReplay)) {
        throw error
      }
    } finally {
      // Like the SDK, stop timing once the response headers arrive. The
      // response body can still be read, and a caller abort still propagates.
      clearTimeout(timer)
    }
    if (delay > 0) await sleep(delay, undefined, { signal })
  }
}

export function discordRestRetryOptions(attemptTimeoutMs: number = DefaultRestOptions.timeout): Pick<RESTOptions, 'makeRequest' | 'retries' | 'timeout'> {
  // The SDK's timer covers the entire hook, so use it only as a backstop.
  // Leave room for each attempt, all backoff waits, and timer overhead.
  const timeout = (retryDelaysMs.length + 1) * attemptTimeoutMs
    + retryDelaysMs.reduce((total, delay) => total + delay, 0) + 1_000
  // The SDK still owns its queue, errors and 429 handling. The hook replaces
  // (rather than multiplies) its immediate 5xx/network retries.
  return { timeout, retries: 0, makeRequest: (url, init) => requestWithRetries(url, init, attemptTimeoutMs) }
}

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
