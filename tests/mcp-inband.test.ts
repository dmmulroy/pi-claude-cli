import type { ToolResultMessage } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vite-plus/test";
import {
  MCP_MAX_RESULT_SIZE_CHARS,
  mcpToolDefinitions,
  mcpToolResultFromPi,
} from "../src/mcp-inband";

const result = (content: ToolResultMessage["content"], isError = false): ToolResultMessage => ({
  role: "toolResult",
  toolCallId: "toolu_01a",
  toolName: "read",
  content,
  isError,
  timestamp: 1,
});

describe("mcpToolResultFromPi", () => {
  it("leaves empty text out, as a history import does", () => {
    expect(
      mcpToolResultFromPi(
        result(
          [
            { type: "text", text: "" },
            { type: "text", text: "a" },
            { type: "image", data: "QUJD", mimeType: "image/png" },
          ],
          true,
        ),
      ),
    ).toEqual({
      content: [
        { type: "text", text: "a" },
        { type: "image", data: "QUJD", mimeType: "image/png" },
      ],
      isError: true,
    });
  });

  it("sends one empty text block for a result with nothing in it", () => {
    for (const content of [[], [{ type: "text" as const, text: "" }]])
      expect(mcpToolResultFromPi(result(content)).content).toEqual([{ type: "text", text: "" }]);
  });
});

describe("mcpToolDefinitions", () => {
  it("asks the CLI to hand the model results whole, up to the most it allows", () => {
    // Without it the CLI replaces a result over 50,000 characters, which
    // pi's read and bash reach, with a preview and a path the model cannot read.
    const [definition] = mcpToolDefinitions([
      { name: "read", description: "Read a file", parameters: { type: "object", properties: {} } },
    ] as never);
    expect(definition?._meta).toEqual({ "anthropic/maxResultSizeChars": 500_000 });
    expect(MCP_MAX_RESULT_SIZE_CHARS).toBeGreaterThan(51_200);
  });
});
