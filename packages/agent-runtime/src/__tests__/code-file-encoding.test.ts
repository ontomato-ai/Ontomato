import { describe, expect, it } from "vitest";
import { codeExecutionRequestSchema } from "@ontomato/contracts/agent-runtime-code";
import { decodeCodeFileContent } from "../code";
import { RuntimeError } from "../errors";

describe("code execution file encoding", () => {
  it("keeps utf8 files as strings and decodes canonical base64 files into exact binary buffers", () => {
    const pdfBytes = Buffer.from([0x25, 0x50, 0x44, 0x46, 0x2d, 0x00, 0xff, 0xfe, 0x80]);
    expect(decodeCodeFileContent({ path: "main.py", content: "print('hi')" })).toBe("print('hi')");
    expect(decodeCodeFileContent({ path: "notes.txt", content: "hello", encoding: "utf8" })).toBe("hello");
    const decoded = decodeCodeFileContent({
      path: "_uploads/doc/sample.pdf",
      content: pdfBytes.toString("base64"),
      encoding: "base64",
    });
    expect(Buffer.isBuffer(decoded)).toBe(true);
    expect(decoded).toEqual(pdfBytes);
  });

  it("rejects malformed base64 payloads with 400 INVALID_CODE_FILE", () => {
    for (const bad of ["abc", "not!valid===", "Zm9v\n"]) {
      let caught: unknown;
      try {
        decodeCodeFileContent({ path: "_uploads/doc/bad.bin", content: bad, encoding: "base64" });
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(RuntimeError);
      expect((caught as RuntimeError).status).toBe(400);
      expect((caught as RuntimeError).code).toBe("INVALID_CODE_FILE");
    }
  });

  it("rejects base64 encoding on the execution entry script", () => {
    const parsed = codeExecutionRequestSchema.safeParse({
      language: "python",
      locale: "en",
      files: [{ path: "main.py", content: Buffer.from("print(1)").toString("base64"), encoding: "base64" }],
      entry: "main.py",
      arguments: [],
      outputPaths: [],
      environment: { values: {}, secrets: {} },
      libraries: [],
      limits: {},
    });
    expect(parsed.success).toBe(false);
  });
});
