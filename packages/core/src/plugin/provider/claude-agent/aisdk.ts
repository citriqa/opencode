export * as ClaudeAISDK from "./aisdk.js"

import type { Context } from "@opencode/plugin/effect/plugin"
import { Effect } from "effect"
import { ClaudeAccounts } from "./claude/accounts.js"
import { ClaudeQueryOptions } from "./claude/query-options.js"
import type { ClaudeSessions } from "./claude/sessions.js"
import { ClaudeAgentLanguageModel } from "./language-model/claude-agent-language-model.js"
import { ClaudeProvider } from "./provider.js"

export const register = Effect.fn("ClaudeAISDK.register")(function* (ctx: Context, sessions: ClaudeSessions.Interface) {
  const context = yield* Effect.context<never>()
  const run = Effect.runPromiseWith(context)
  const runFork = Effect.runForkWith(context)
  // The converter warns per thinking block. Once the signature label stops decoding it would warn on nearly every
  // step, so one warning per registration is logged; it is enough to notice and fix the decoder.
  let warned = false
  const warn: ClaudeAgentLanguageModel.Dependencies["warn"] = (message, fields) => {
    if (warned) return
    warned = true
    runFork(Effect.logWarning(message, fields))
  }
  const accounts = ClaudeAccounts.make({ sessions, storage: ctx.storage })
  yield* ctx.aisdk.hook(
    "sdk",
    (evt) =>
      Effect.sync(() => {
        if (evt.package !== ClaudeProvider.PACKAGE) return
        // opencode spreads the model's settings into options, next to the configured headers and body
        const connection = ClaudeQueryOptions.connectionEnv({
          settings: evt.options,
          headers: evt.options.headers,
          body: evt.options.body,
        })
        const configDirs = ClaudeQueryOptions.configDirs(evt.options.configDir)
        const dependencies: ClaudeAgentLanguageModel.Dependencies = {
          run: (request, signal) => run(accounts.run(request, configDirs), { signal }),
          warn,
        }
        evt.sdk = {
          languageModel: (modelID: string) => new ClaudeAgentLanguageModel.Model(modelID, dependencies, connection),
        }
      }),
    { providerID: ClaudeProvider.ID },
  )
})
