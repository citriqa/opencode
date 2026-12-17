import { describe, expect, test } from "bun:test"
import { SignatureLabel } from "@opencode/core/plugin/provider/claude-agent/language-model/signature-label"
import { SignatureFixtures } from "../lib/signatures"

describe("signature labels", () => {
  test("reads the label from a signature's plaintext header", () => {
    expect(SignatureLabel.read(SignatureFixtures.narration)).toEqual({ kind: "progress-update", label: "narration" })
    expect(SignatureLabel.read(SignatureFixtures.thinking)).toEqual({ kind: "reasoning", label: "thinking" })
    expect(SignatureLabel.read(SignatureFixtures.unknown)).toEqual({ kind: undefined, label: "summary" })
  })

  test("reads anything malformed as no label instead of throwing", () => {
    const truncated = SignatureFixtures.narration.slice(0, 40)
    for (const signature of [undefined, "", "not base64!", "CAQS", "CAQSAA==", "CAQS/////w==", truncated])
      expect(SignatureLabel.read(signature)).toEqual({ kind: undefined, label: undefined })
    for (let round = 0; round < 2000; round++) {
      const bytes = crypto.getRandomValues(new Uint8Array(1 + (round % 64)))
      expect(() => SignatureLabel.read(Buffer.from(bytes).toString("base64"))).not.toThrow()
    }
  })
})
