export * as SignatureLabel from "./signature-label.js"

// Reads which kind of thinking block a signature belongs to. Anthropic does not document this: with summarized display
// a progress update (the note the model writes for the user before a tool call) is "not distinguishable from a
// reasoning block" (https://platform.claude.com/docs/en/build-with-claude/thinking#progress-updates), but its
// signature says what it is.
//
// A signature is standard base64 of a protobuf message. Field 2 of it is a message whose field 1 is a plaintext
// header; the rest is encrypted. Field 8 of the header is a string: "thinking" for a reasoning block, "narration" for
// a progress update. On Claude Opus 5.5 and Sonnet 5.5 the header is {1: 20, 3: 2, 7: 1, 8: label}; the older layout
// seen on Claude Haiku 4.5 has more header fields but keeps the label in field 8 at the same path.
//
// Evidence, from 10,147 signatures in local Claude Code transcripts (Opus 5.5 and Sonnet 5.5, Claude Code 2.1.303 to
// 2.1.347): every one decoded to one of the two labels; all 1,374 thinking blocks that directly followed another
// thinking block were "narration" and all blocks before them "thinking"; "narration" never occurred in a message that
// had a text block or no tool call. Since the format can change without notice, the converter cross-checks the label
// against the block's position and warns when they disagree or the label does not decode.

export type Kind = "progress-update" | "reasoning"

export interface Result {
  // Undefined when the label is missing or not one of the known values.
  readonly kind: Kind | undefined
  // The decoded label, for diagnostics. Undefined when the signature does not decode.
  readonly label: string | undefined
}

const KINDS: Readonly<Record<string, Kind>> = { narration: "progress-update", thinking: "reasoning" }
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/
const WIRE = { varint: 0, fixed64: 1, bytes: 2, fixed32: 5 } as const

// Never throws: anything that does not have the expected shape reads as no label.
export function read(signature: string | undefined): Result {
  const label = signature ? decode(signature) : undefined
  return { kind: label === undefined ? undefined : KINDS[label], label }
}

function decode(signature: string) {
  // Buffer.from skips characters outside the alphabet instead of failing, so check the alphabet first.
  if (signature.length % 4 !== 0 || !BASE64.test(signature)) return
  const bytes = Buffer.from(signature, "base64")
  const body = field(bytes, { start: 0, end: bytes.length }, 2)
  const header = body && field(bytes, body, 1)
  const label = header && field(bytes, header, 8)
  if (!label) return
  return new TextDecoder("utf-8", { fatal: false }).decode(bytes.subarray(label.start, label.end))
}

interface Range {
  readonly start: number
  readonly end: number
}

// The first length-delimited field `number` among the protobuf fields in `range`, or undefined if the range does not
// parse as protobuf before reaching it.
function field(bytes: Uint8Array, range: Range, number: number): Range | undefined {
  let offset = range.start
  while (offset < range.end) {
    const key = varint(bytes, offset, range.end)
    if (!key) return
    offset = key.next
    const wire = key.value % 8
    const fieldNumber = Math.floor(key.value / 8)
    if (wire === WIRE.varint) {
      const skipped = varint(bytes, offset, range.end)
      if (!skipped) return
      offset = skipped.next
      continue
    }
    if (wire === WIRE.fixed64 || wire === WIRE.fixed32) {
      offset += wire === WIRE.fixed64 ? 8 : 4
      if (offset > range.end) return
      continue
    }
    if (wire !== WIRE.bytes) return
    const length = varint(bytes, offset, range.end)
    if (!length || length.value > range.end - length.next) return
    const value = { start: length.next, end: length.next + length.value }
    if (fieldNumber === number) return value
    offset = value.end
  }
}

function varint(bytes: Uint8Array, offset: number, end: number) {
  let value = 0
  // Seven bytes carry 49 bits, within a safe integer; longer values are not lengths or field keys of a real header.
  for (let index = 0; index < 7 && offset + index < end; index++) {
    const byte = bytes[offset + index]!
    value += (byte & 0x7f) * 2 ** (7 * index)
    if (byte < 0x80) return { value, next: offset + index + 1 }
  }
}
