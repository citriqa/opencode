export * as AISDKProvisional from "./aisdk-provisional.js"

import type { LanguageModelV3StreamPart } from "@ai-sdk/provider"
import { Schema } from "effect"

// An AI SDK stream has no part for text whose kind is not decided yet, so a provider sends it as a `raw` part with
// this value, and the adapter turns it into a `provisional-delta` event. The Claude agent provider holds a thinking
// block until its signature decides whether it is reasoning or a progress update; these parts let its text stream
// live in the meantime. The decided part follows with the same id and the full text.
export const TYPE = "opencode-provisional"

export const Value = Schema.Struct({
  type: Schema.Literal(TYPE),
  id: Schema.String,
  delta: Schema.String,
})
export type Value = Schema.Schema.Type<typeof Value>

export const part = (id: string, delta: string): LanguageModelV3StreamPart => ({
  type: "raw",
  rawValue: { type: TYPE, id, delta } satisfies Value,
})

/** The provisional text a raw part's value carries, or none for any other raw value. */
export const decode = Schema.decodeUnknownOption(Value)
