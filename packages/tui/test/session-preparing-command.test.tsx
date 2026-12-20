import { expect, test } from "bun:test"
import { createTestRenderer } from "@opentui/core/testing"
import { Effect, FileSystem } from "effect"
import { Global } from "@opencode/util/global"
import type { SessionMessageInfo } from "@opencode/client"
import { createEventStream, createFetch, directory, json } from "./fixture/tui-client"
import { tmpdir } from "./fixture/fixture"

const session = {
  id: "ses_preparing_command",
  title: "Preparing command",
  projectID: "proj_test",
  location: { directory },
  cost: 0,
  tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
  time: { created: 0, updated: 0 },
}
const model = { providerID: "fixture", id: "fixture" }
const messages: SessionMessageInfo[] = [
  { type: "user", id: "user", text: "Run it", time: { created: 1 } },
  {
    type: "assistant",
    id: "assistant",
    agent: "build",
    model,
    time: { created: 2 },
    content: [
      { type: "tool", id: "shell", name: "shell", time: { created: 2 }, state: { status: "streaming", input: "" } },
    ],
  },
]

// The row of a command whose text has not arrived yet reads "Preparing command…", whole.
test("a command still streaming in shows its whole placeholder", async () => {
  await using state = await tmpdir()
  const setup = await createTestRenderer({ width: 100, height: 40, kittyKeyboard: true, targetFps: 240, maxFps: 1000 })
  await setup.renderer.setupTerminal()
  setup.renderer.start()
  const calls = createFetch((url) => {
    if (url.pathname === "/api/session") return json({ data: [session], cursor: {} })
    if (url.pathname === `/api/session/${session.id}`) return json({ data: session })
    if (url.pathname === `/api/session/${session.id}/message`) return json({ data: messages.toReversed(), cursor: {} })
    if (url.pathname === `/api/session/${session.id}/inbox` || url.pathname === `/api/session/${session.id}/permission`)
      return json({ data: [] })
  }, createEventStream())
  const server = Bun.serve({ port: 0, idleTimeout: 0, fetch: (request) => calls.fetch(request) })
  const { run } = await import("../src/app")
  const ready = Promise.withResolvers<void>()
  const task = Effect.runPromise(
    run({
      app: { name: "test", version: "test", channel: "test" },
      server: { endpoint: { url: server.url.toString() } },
      config: {
        get: async () => ({
          animations: false,
          tabs: { enabled: false },
          session: { verbosity: "compact" },
        }),
        update: async () => ({}),
      },
      packages: { prepare: async () => ({ directory: "" }) },
      args: { sessionID: session.id },
      terminalHandoff: async () => ({ renderer: setup.renderer, mode: "dark", complete: ready.resolve }),
      log: () => {},
    }).pipe(Effect.provide(Global.layerWith({ state: state.path })), Effect.provide(FileSystem.layerNoop({}))),
  )
  try {
    await Promise.race([ready.promise, task])
    await setup.waitForFrame((frame) => frame.includes("Run it"))
    await setup.waitForVisualIdle({ quietFrames: 3 })
    expect(setup.captureCharFrame()).toContain("⋯ Preparing command…")
  } finally {
    setup.renderer.destroy()
    await task
    await server.stop()
  }
}, 20000)
