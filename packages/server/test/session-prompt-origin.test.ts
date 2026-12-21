import fs from "node:fs/promises"
import path from "node:path"
import { expect } from "bun:test"
import { OpenCode } from "@opencode/client"
import { SessionPromptOrigin } from "@opencode/core/session/prompt-origin"
import { Effect } from "effect"
import { tmpdirScoped } from "../../core/test/fixture/tmpdir"
import { it } from "../../core/test/lib/effect"
import { ServerFetch } from "../src/fetch"

const client = (handler: (request: Request) => Promise<Response>) =>
  OpenCode.make({
    baseUrl: "http://opencode.local",
    fetch: Object.assign((input: string | URL | Request, init?: RequestInit) => handler(new Request(input, init)), {
      preconnect: fetch.preconnect,
    }),
  })

it.live("marks a prompt received over HTTP as the client's, keeping the metadata the client sent", () =>
  Effect.gen(function* () {
    const dir = (yield* tmpdirScoped("opencode-prompt-origin-")).path
    yield* Effect.gen(function* () {
      const global = path.join(dir, "global")
      const project = path.join(dir, "project")
      yield* Effect.promise(async () => {
        await fs.mkdir(global, { recursive: true })
        await fs.mkdir(project, { recursive: true })
      })
      const handler = yield* ServerFetch.make({
        app: { version: "test" },
        database: { path: path.join(dir, "opencode.db") },
        config: { directory: global, project: true, claude: false },
        models: { fetch: false },
        fs: { filewatcher: false },
      })
      const api = client(handler)

      yield* Effect.promise(async () => {
        const session = await api.session.create({ location: { directory: project } })
        // A client's own value under the key does not survive: the server owns the mark.
        const queued = await api.session.prompt({
          sessionID: session.id,
          text: "Hello",
          metadata: { displayText: "Hi", [SessionPromptOrigin.KEY]: "spoofed" },
          delivery: "queue",
          resume: false,
        })
        expect(await api.session.inbox.list({ sessionID: session.id })).toMatchObject([
          {
            id: queued.id,
            payload: {
              metadata: { displayText: "Hi", [SessionPromptOrigin.KEY]: SessionPromptOrigin.CLIENT },
            },
          },
        ])
      })
    }).pipe(Effect.scoped)
  }),
)
