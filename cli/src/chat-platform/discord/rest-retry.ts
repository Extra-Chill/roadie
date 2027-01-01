import { randomBytes } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'
import { DefaultRestOptions, type REST, type RESTOptions } from 'discord.js'

const messageRoute = /\/channels\/\d+\/messages$/
const callbackRoute = /\/interactions\/\d+\/[^/]+\/callback$/
// 8.5s of cumulative waits, all under the SDK's single 15s timeout.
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

const makeRequest: RESTOptions['makeRequest'] = async (url, init) => {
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
  for (let attempt = 0; ; attempt++) {
    const delay = delays[attempt]
    signal?.throwIfAborted()
    try {
      const response = await DefaultRestOptions.makeRequest(url, { ...init, signal })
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
      if (delay === undefined || signal?.aborted || !isRetryableConnectionError(error, safeToReplay)) throw error
    }
    if (delay > 0) await sleep(delay, undefined, { signal })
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
