export * as SessionPromptOrigin from "./prompt-origin.js"

import { Schema } from "effect"

/**
 * Who started a round of a Session: {@link CLIENT}, a person through a client (the server's HTTP prompt route), or
 * {@link AGENT}, an agent or plugin inside the server (a parent's subagent tool, a command, an automation), which
 * call the Session API directly. A subagent's rounds that only a client started do not report to its parent
 * (`SubagentReport`).
 */
export const Origin = Schema.Literals(["client", "agent"])
export type Origin = typeof Origin.Type

export const CLIENT = "client" satisfies Origin
export const AGENT = "agent" satisfies Origin

/**
 * The metadata key that carries an {@link Origin}: on a user message the HTTP prompt route sets it to {@link CLIENT},
 * over any value the client sent; on a background notice it is the origin of the round that launched the work
 * (`Job.start` records it, inbox admission copies it).
 */
export const KEY = "origin"

/** `metadata` with the {@link KEY} mark of a prompt received from a client. */
export const markClient = (metadata: Readonly<Record<string, unknown>> | undefined): Record<string, unknown> => ({
  ...metadata,
  [KEY]: CLIENT,
})

/**
 * The origin of an input message from its type and the value of its {@link KEY}: a user message is a client's only
 * when marked, as every other prompt comes from inside the server. A synthetic message has one only when it is a
 * background notice that carries it; others (goal and watch notices, a report of a subagent whose Job had ended, the
 * result of a person's own `!` shell command) are undefined, as nothing records who caused them.
 */
export const ofInput = (type: "user" | "synthetic", value: unknown): Origin | undefined => {
  if (type === "user") return value === CLIENT ? CLIENT : AGENT
  return Schema.is(Origin)(value) ? value : undefined
}
