import { SessionMessage } from "@opencode/schema/session-message"

export const CONTINUE_AFTER_USAGE_RESET =
  "The usage reset finished. Continue from where you left off without repeating completed work."

const CONTINUE_DESCRIPTION = "Usage reset finished"
const ROTATE_RETRY_BASE_MS = 15_000
const ROTATE_RETRY_MAX_MS = 60_000
const CONNECT_POLL_MS = 500
const SUBMIT_RETRY_BASE_MS = 1_000
const SUBMIT_RETRY_MAX_MS = 15_000

export type UsageResetResult = {
  readonly ok: boolean
  readonly method?: string
  readonly ip?: string
  readonly previous?: string
  readonly proxy?: string
  readonly error?: string
}

export type UsageContinueRequest = {
  readonly id: string
  readonly sessionID: string
  readonly text: string
  readonly description: string
  readonly delivery: "steer"
  readonly resume: boolean
}

export type UsageAutoContinueOutcome = "continued" | "skipped" | "disposed"

export type UsageAutoContinueOptions = {
  readonly sessionID: string
  readonly type: string
  readonly message?: string
  readonly rotate: (input: { readonly type: string; readonly message?: string }) => Promise<UsageResetResult>
  readonly connected: () => boolean
  readonly synthetic: (input: UsageContinueRequest) => Promise<unknown>
  readonly disposed: () => boolean
  readonly notify: (variant: "info" | "success" | "warning" | "error", message: string, duration: number) => void
  readonly shouldContinue?: () => boolean
  readonly wait?: (ms: number) => Promise<void>
  readonly continueID?: string
}

/** Free and Go allowance refusals the fork rotates IPs and restarts the service for. */
export function isGoOrFreeLimitError(
  error: { readonly type?: string; readonly message?: string } | undefined,
): boolean {
  if (!error) return false
  if (error.type === "provider.free-limit" || error.type === "provider.go-limit") return true
  if (error.type !== "provider.go-access") return false
  return /go usage limit (?:reached|exceeded)|free usage limit (?:reached|exceeded)/i.test(error.message ?? "")
}

function defaultWait(ms: number) {
  return new Promise<void>((resolve) => {
    setTimeout(resolve, ms).unref()
  })
}

function rotationDelay(attempt: number) {
  return Math.min(ROTATE_RETRY_BASE_MS * 2 ** Math.min(attempt - 1, 2), ROTATE_RETRY_MAX_MS)
}

function submitDelay(attempt: number) {
  return Math.min(SUBMIT_RETRY_BASE_MS * 2 ** Math.min(attempt - 1, 4), SUBMIT_RETRY_MAX_MS)
}

function seconds(ms: number) {
  return Math.ceil(ms / 1000)
}

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : String(error)
}

function statusOf(error: unknown): number | undefined {
  if (typeof error !== "object" || error === null) return undefined
  if (!("reason" in error) || error.reason !== "UnexpectedStatus") return undefined
  if (!("cause" in error) || typeof error.cause !== "object" || error.cause === null) return undefined
  if (!("status" in error.cause)) return undefined
  return typeof error.cause.status === "number" ? error.cause.status : undefined
}

function rotationSummary(result: UsageResetResult) {
  return `IP rotated (${result.method ?? "proxy"}: ${result.ip ?? "ready"})`
}

/**
 * Rotates the IP and restarts the managed service when a free or Go usage limit is hit, then resumes the
 * interrupted session with a synthetic continuation. Rotation and submission retry until they succeed,
 * the session is continued another way, or the app exits, so an overnight turn keeps going after limits.
 */
export async function autoContinueAfterUsageReset(
  options: UsageAutoContinueOptions,
): Promise<UsageAutoContinueOutcome> {
  const wait = options.wait ?? defaultWait
  const label =
    options.type === "provider.go-limit" || /go usage limit/i.test(options.message ?? "")
      ? "OpenCode Go limit reached"
      : "Usage limit reached"
  const notify = (variant: "info" | "success" | "warning" | "error", message: string, duration = 7_000) => {
    if (!options.disposed()) options.notify(variant, message, duration)
  }
  const interrupted = () => options.shouldContinue?.() ?? true

  let rotationAttempt = 0
  let rotated: UsageResetResult | undefined
  while (!options.disposed()) {
    if (!interrupted()) {
      notify("info", "Session continued another way; skipping IP rotation.")
      return "skipped"
    }
    rotationAttempt++
    notify(
      "info",
      `${label} — rotating IP${rotationAttempt > 1 ? ` (attempt ${rotationAttempt})` : ""}…`,
      60_000,
    )
    const result = await options
      .rotate({ type: options.type, message: options.message })
      .then(
        (value): UsageResetResult => value,
        (error): UsageResetResult => ({ ok: false, error: errorMessage(error) }),
      )
    if (options.disposed()) return "disposed"
    if (result.ok) {
      rotated = result
      break
    }
    const delay = rotationDelay(rotationAttempt)
    notify(
      "error",
      `${result.error ?? "IP rotation failed"}. Retrying in ${seconds(delay)}s.`,
      7_000,
    )
    await wait(delay)
  }
  if (!rotated || options.disposed()) return "disposed"

  const summary = rotationSummary(rotated)
  notify("info", `${summary} — reconnecting and continuing…`, 60_000)

  const id = options.continueID ?? SessionMessage.ID.create()
  let submitAttempt = 0
  while (!options.disposed()) {
    if (!interrupted()) {
      notify("info", "Session continued another way; skipping automatic resume.")
      return "skipped"
    }
    if (!options.connected()) {
      await wait(CONNECT_POLL_MS)
      continue
    }
    try {
      await options.synthetic({
        id,
        sessionID: options.sessionID,
        text: CONTINUE_AFTER_USAGE_RESET,
        description: CONTINUE_DESCRIPTION,
        delivery: "steer",
        resume: true,
      })
      notify("success", `${summary}. Continuing.`)
      return "continued"
    } catch (error) {
      if (options.disposed()) return "disposed"
      if (statusOf(error) === 404) {
        notify("error", "Session no longer exists; the usage reset could not resume it.")
        return "skipped"
      }
      submitAttempt++
      const delay = submitDelay(submitAttempt)
      if (submitAttempt === 1)
        notify(
          "warning",
          `Could not resume after IP rotation (${errorMessage(error)}). Retrying in ${seconds(delay)}s.`,
          7_000,
        )
      await wait(delay)
    }
  }
  return "disposed"
}
