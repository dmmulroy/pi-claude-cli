import { describe, expect, it } from "vite-plus/test";
import { MCP_MAX_RESULT_SIZE_CHARS } from "../src/cli-tool-result";
import { mcpToolDefinitions } from "../src/mcp-inband";

describe("mcpToolDefinitions", () => {
  it("asks the CLI to hand the model results whole, up to the most it allows", () => {
    // Without it the CLI replaces a result over 50,000 characters, which
    // pi's read and bash reach, with a preview and a path the model cannot read.
    const [definition] = mcpToolDefinitions([
      { name: "read", description: "Read a file", parameters: { type: "object", properties: {} } },
    ] as never);
    expect(definition?._meta).toEqual({
      "anthropic/maxResultSizeChars": MCP_MAX_RESULT_SIZE_CHARS,
    });
  });
});
