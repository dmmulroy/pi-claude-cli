// What Claude Code does with pi's tool results, as seen on the wire with the
// relay dump (claude 2.1.332). A history import must send what the warm
// process sent, or the prompt cache is missed from that result on; and a
// result the CLI would shorten must reach the model through an import.
import type { ToolResultMessage } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vite-plus/test";
import {
  CLI_EMPTY_TOOL_ERROR_TEXT,
  CLI_MAX_TOOL_ERROR_CHARS,
  MCP_MAX_RESULT_SIZE_CHARS,
  cliTakesToolResultWhole,
  cliToolResult,
  mcpToolResultFromPi,
} from "../src/cli-tool-result";

const image = { type: "image" as const, data: "QUJD", mimeType: "image/png" };
const text = (value: string) => ({ type: "text" as const, text: value });

const result = (
  content: ToolResultMessage["content"],
  overrides: Partial<ToolResultMessage> = {},
): ToolResultMessage => ({
  role: "toolResult",
  toolCallId: "toolu_01a",
  toolName: "read",
  content,
  isError: false,
  timestamp: 1,
  ...overrides,
});
const error = (content: ToolResultMessage["content"]) => result(content, { isError: true });

describe("cliToolResult", () => {
  it("sends an error as one string, its texts joined by a newline", () => {
    const block = cliToolResult(
      "toolu_01a",
      error([text("first block"), text(""), text("second block")]),
    );
    expect(block).toEqual({
      type: "tool_result",
      content: "first block\nsecond block",
      is_error: true,
      tool_use_id: "toolu_01a",
    });
    // The CLI's own key order, which differs from a successful result's.
    expect(Object.keys(block)).toEqual(["type", "content", "is_error", "tool_use_id"]);
  });

  it("trims an error's text, as the CLI does", () => {
    expect(cliToolResult("toolu_01a", error([text("\n  failed\n\n")])).content).toBe("failed");
  });

  it("leaves an error's images out, as the CLI does", () => {
    expect(cliToolResult("toolu_01a", error([text("see image"), image])).content).toBe("see image");
  });

  it("sends an error with no text as the CLI's failure text", () => {
    for (const content of [[], [text("")], [text(" \n")], [image]])
      expect(cliToolResult("toolu_01a", error(content)).content).toBe(CLI_EMPTY_TOOL_ERROR_TEXT);
  });

  it("sends an empty result as the CLI's no-output text, with the tool's Claude name", () => {
    expect(cliToolResult("toolu_01a", result([], { toolName: "deploy.prod" })).content).toMatch(
      /^\(mcp__custom-tools__deploy_prod_[0-9a-f]{8} completed with no output\)$/,
    );
  });

  it("keeps any other result's blocks, in the CLI's key order", () => {
    const block = cliToolResult("toolu_01a", result([text("a"), image, text("")]));
    expect(block).toEqual({
      tool_use_id: "toolu_01a",
      type: "tool_result",
      content: [
        { type: "text", text: "a" },
        { type: "image", source: { type: "base64", media_type: "image/png", data: "QUJD" } },
      ],
    });
    expect(Object.keys(block)).toEqual(["tool_use_id", "type", "content"]);
  });
});

describe("mcpToolResultFromPi", () => {
  it("leaves empty text out, as the import does", () => {
    expect(mcpToolResultFromPi(error([text(""), text("a"), image]))).toEqual({
      content: [text("a"), { type: "image", data: "QUJD", mimeType: "image/png" }],
      isError: true,
    });
  });

  it("sends one empty text block for a result with nothing in it", () => {
    for (const content of [[], [text("")]])
      expect(mcpToolResultFromPi(result(content)).content).toEqual([text("")]);
  });
});

describe("cliTakesToolResultWhole", () => {
  it("takes a result up to the size every pi tool asks for", () => {
    expect(cliTakesToolResultWhole(result([text("x".repeat(MCP_MAX_RESULT_SIZE_CHARS))]))).toBe(
      true,
    );
    // pi's read and bash stop at 50 KB, past the CLI's default of 50,000.
    expect(cliTakesToolResultWhole(result([text("x".repeat(51_200))]))).toBe(true);
  });

  it("refuses a longer result, counting every text block", () => {
    const half = "x".repeat(MCP_MAX_RESULT_SIZE_CHARS / 2);
    expect(cliTakesToolResultWhole(result([text(half), text(`${half}y`)]))).toBe(false);
  });

  it("takes any result with an image, which the CLI never writes to a file", () => {
    expect(
      cliTakesToolResultWhole(result([text("x".repeat(MCP_MAX_RESULT_SIZE_CHARS + 1)), image])),
    ).toBe(true);
  });

  it("refuses an error the CLI would cut in the middle, measured after trimming", () => {
    const longest = "x".repeat(CLI_MAX_TOOL_ERROR_CHARS);
    expect(cliTakesToolResultWhole(error([text(`\n${longest}\n`)]))).toBe(true);
    expect(cliTakesToolResultWhole(error([text(`${longest}x`)]))).toBe(false);
    // Two blocks are joined by one newline, which counts.
    const half = "x".repeat(CLI_MAX_TOOL_ERROR_CHARS / 2);
    expect(cliTakesToolResultWhole(error([text(half), text(half)]))).toBe(false);
  });
});
