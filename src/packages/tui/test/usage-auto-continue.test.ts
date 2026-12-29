import { expect, test } from "bun:test"
import {
  autoContinueAfterUsageReset,
  CONTINUE_AFTER_USAGE_RESET,
  isGoOrFreeLimitError,
  type UsageContinueRequest,
} from "../src/util/usage-auto-continue"

test("usage limit detection matches free and Go refusals only", () => {
  expect(isGoOrFreeLimitError({ type: "provider.free-limit", message: "" })).toBe(true)
  expect(isGoOrFreeLimitError({ type: "provider.go-limit", message: "" })).toBe(true)
  expect(isGoOrFreeLimitError({ type: "provider.go-access", message: "go usage limit reached" })).toBe(true)
  expect(isGoOrFreeLimitError({ type: "provider.go-access", message: "Subscription ended" })).toBe(false)
  expect(isGoOrFreeLimitError({ type: "provider.rate-limit", message: "free usage limit reached" })).toBe(false)
})

test("rotates until success, waits to reconnect, and sends one continuation", async () => {
  const runs: string[] = []
  const waits: number[] = []
  let connected = false
  let connectedChecks = 0
  const outcome = await autoContinueAfterUsageReset({
    sessionID: "ses_test2",
    type: "provider.go-limit",
    message: "OpenCode Go 5 hour usage limit reached",
    rotate: async () => {
      runs.push("rotate")
      return runs.length === 1 ? { ok: false, error: "busy" } : { ok: true, method: "warp", ip: "203.0.113.5" }
    },
    connected: () => {
      connectedChecks++
      return connected
    },
    synthetic: async (request: UsageContinueRequest) => {
      runs.push(`synthetic:${request.text}`)
      expect(request.id.startsWith("msg_")).toBe(true)
      expect(request.sessionID).toBe("ses_test2")
      expect(request.description).toBe("Usage reset finished")
      expect(request.delivery).toBe("steer")
      expect(request.resume).toBe(true)
    },
    disposed: () => false,
    notify: () => {},
    wait: async (ms) => {
      waits.push(ms)
      if (ms === 500) connected = true
    },
  })
  expect(outcome).toBe("continued")
  expect(runs).toEqual(["rotate", "rotate", `synthetic:${CONTINUE_AFTER_USAGE_RESET}`])
  expect(waits).toEqual([15_000, 500])
  expect(connectedChecks).toBeGreaterThanOrEqual(1)
})

test("reuses one continuation ID when submission retries", async () => {
  const seenIDs: string[] = []
  let attempts = 0
  const outcome = await autoContinueAfterUsageReset({
    sessionID: "ses_retry",
    type: "provider.free-limit",
    rotate: async () => ({ ok: true, method: "tor", ip: "198.51.100.9" }),
    connected: () => true,
    synthetic: async (request) => {
      seenIDs.push(request.id)
      attempts++
      if (attempts === 1) throw new Error("connection dropped")
    },
    disposed: () => false,
    notify: () => {},
    wait: async () => {},
  })
  expect(outcome).toBe("continued")
  expect(attempts).toBe(2)
  expect(seenIDs[0]).toBe(seenIDs[1])
})

test("stops retrying when the session no longer exists", async () => {
  const toasts: string[] = []
  let attempts = 0
  const outcome = await autoContinueAfterUsageReset({
    sessionID: "ses_missing",
    type: "provider.free-limit",
    rotate: async () => ({ ok: true, method: "warp", ip: "203.0.113.5" }),
    connected: () => true,
    synthetic: async () => {
      attempts++
      throw Object.assign(new Error("not found"), { reason: "UnexpectedStatus", cause: { status: 404 } })
    },
    disposed: () => false,
    notify: (_variant, message) => {
      toasts.push(message)
    },
    wait: async () => {},
  })
  expect(outcome).toBe("skipped")
  expect(attempts).toBe(1)
  expect(toasts.at(-1)).toContain("Session no longer exists")
})

test("skips rotation when the session was already continued", async () => {
  let rotations = 0
  const outcome = await autoContinueAfterUsageReset({
    sessionID: "ses_continued",
    type: "provider.free-limit",
    rotate: async () => {
      rotations++
      return { ok: true }
    },
    connected: () => true,
    synthetic: async () => undefined,
    disposed: () => false,
    notify: () => {},
    shouldContinue: () => false,
  })
  expect(outcome).toBe("skipped")
  expect(rotations).toBe(0)
})

test("stops retrying rotation after disposal", async () => {
  let disposed = false
  let rotations = 0
  const outcome = await autoContinueAfterUsageReset({
    sessionID: "ses_disposed",
    type: "provider.free-limit",
    rotate: async () => {
      rotations++
      return { ok: false, error: "still resetting" }
    },
    connected: () => true,
    synthetic: async () => undefined,
    disposed: () => disposed,
    notify: () => {},
    wait: async () => {
      disposed = true
    },
  })
  expect(outcome).toBe("disposed")
  expect(rotations).toBe(1)
})
