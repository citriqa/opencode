import { Agent } from "@opencode/schema/agent"
import { VideoID } from "@opencode/schema/generate"
import { ShellPersistent } from "@opencode/schema/shell-persistent"
import { Tool } from "@opencode/schema/tool"
import { Schema } from "effect"
import { Environment } from "../environment/index.js"
import { SessionMessage } from "../session/message.js"
import { SessionPromptOrigin } from "../session/prompt-origin.js"
import { SessionSchema } from "../session/schema.js"

const Shell = Schema.Struct({
  kind: Schema.Literal("shell"),
  sessionID: SessionSchema.ID,
  shellID: Schema.String,
  command: Schema.String,
  ...ShellPersistent.fields,
})
const Image = Schema.Struct({
  kind: Schema.Literal("image"),
  sessionID: SessionSchema.ID,
  path: Schema.String,
  model: Schema.String,
})
const Video = Schema.Struct({
  kind: Schema.Literal("video"),
  sessionID: SessionSchema.ID,
  path: Schema.String,
})
const subagent = {
  kind: Schema.Literal("subagent"),
  childSessionID: SessionSchema.ID,
  agent: Schema.String,
  description: Schema.String,
}

const CodeMode = Schema.Struct({ kind: Schema.Literal("codemode"), sessionID: SessionSchema.ID, jobID: Schema.String })
export const OutstandingItem = Schema.Union([
  Shell,
  Image,
  Video,
  CodeMode,
  Schema.Struct({ ...subagent, sessionID: SessionSchema.ID }),
])
export type OutstandingItem = typeof OutstandingItem.Type

// Who started the round that launched the work (`Job.start`); its completion notice carries it. A record written
// before it existed has none: replayed as settled, its notice has no known origin; started again by a restart, it
// takes the origin of the Session's latest round.
const launched = { origin: Schema.optionalKey(SessionPromptOrigin.Origin) }

export const RecoverySchema = Schema.Union([
  Schema.Struct({ ...CodeMode.fields, ...launched }),
  Schema.Struct({ ...Shell.fields, ...launched }),
  Schema.Struct({ ...Image.fields, ...launched }),
  Schema.Struct({
    ...Video.fields,
    ...launched,
    videoID: VideoID,
    target: Schema.optionalKey(
      Schema.Struct({
        base: Environment.Place,
        cwd: Schema.optionalKey(Environment.Place),
        agent: Schema.optionalKey(Agent.ID),
        messageID: SessionMessage.ID,
        callID: Tool.CallID,
        authorizedExternal: Schema.Array(Schema.String),
      }),
    ),
  }),
  Schema.Struct({
    ...subagent,
    ...launched,
    parentSessionID: SessionSchema.ID,
    outstanding: Schema.optionalKey(Schema.Array(OutstandingItem)),
    /** Report cursor: only turns after this sequence belong to a held subagent's next report. */
    afterSeq: Schema.optionalKey(Schema.Number),
  }),
])

export type Recovery = typeof RecoverySchema.Type

/**
 * How running work is listed: its recovery without what only restarting or attributing it needs (a video's request,
 * the launching round's origin, a subagent's own outstanding work). A subagent is listed under its parent.
 */
export const outstandingItem = (recovery: Recovery): OutstandingItem => {
  if (recovery.kind === "codemode") return { kind: "codemode", sessionID: recovery.sessionID, jobID: recovery.jobID }
  if (recovery.kind === "shell")
    return { kind: "shell", sessionID: recovery.sessionID, shellID: recovery.shellID, command: recovery.command }
  if (recovery.kind === "image")
    return { kind: "image", sessionID: recovery.sessionID, path: recovery.path, model: recovery.model }
  if (recovery.kind === "video") return { kind: "video", sessionID: recovery.sessionID, path: recovery.path }
  return {
    kind: "subagent",
    sessionID: recovery.parentSessionID,
    childSessionID: recovery.childSessionID,
    agent: recovery.agent,
    description: recovery.description,
  }
}
