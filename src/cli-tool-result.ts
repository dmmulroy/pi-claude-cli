/**
 * pi's tool results on the CLI's wire: how a result reaches the model, and
 * whether it reaches it whole.
 *
 * A result gets to the model one of two ways. A warm process blocked on the
 * in-band `tools/call` is answered with `mcpToolResultFromPi`, and the CLI
 * renders that into the request itself. A fresh process gets pi's history as
 * an import, and `cliToolResult` writes the block the CLI would have sent. The
 * two must give the same bytes, or the next import misses the prompt cache
 * from that result on, so both live here with the CLI's rules. Checked on
 * the wire, with the relay dump, against claude 2.1.332:
 *
 * - An error is one string: its texts joined by a newline and trimmed, images
 *   left out, `CLI_EMPTY_TOOL_ERROR_TEXT` when nothing is left, and keys in
 *   the order `type, content, is_error, tool_use_id`.
 * - A result with no content is `(<tool> completed with no output)`.
 * - Any other result is its blocks, unchanged.
 *
 * The CLI also shortens what it is handed, which an import does not do:
 *
 * - an error longer than `CLI_MAX_TOOL_ERROR_CHARS` keeps its first and last
 *   5,000 characters around `... [N characters truncated] ...`;
 * - a result without images whose text is longer than
 *   `MCP_MAX_RESULT_SIZE_CHARS` (the most a tool's `_meta` may allow; 50,000
 *   without it) is written to `~/.claude/projects` and replaced by a preview
 *   and that file's path, which the model has no tool to read;
 * - past `MAX_MCP_OUTPUT_TOKENS` (lifted at launch, `src/claude-cli.ts`) it
 *   is replaced the same way.
 *
 * pi owns its tool output: its tools truncate their own and its own
 * Anthropic provider sends what they return. A result the CLI would shorten
 * is therefore never handed to a held call (`cliTakesToolResultWhole`); the
 * episode imports pi's history into a fresh process instead, and the import
 * sends it whole.
 *
 * Pure, so the import (`pi-context`), the handoff decision (`episode-mode`)
 * and the held call (`episode`) share it and it is unit tested.
 */

import type { ImageContent, Message, TextContent } from "@earendil-works/pi-ai";
import type { CliTextOrImageBlock, CliUserContentBlock } from "./cli-protocol.ts";
import type { McpToolResult } from "./mcp-inband.ts";
import { claudeToolName } from "./tool-mapping.ts";

type ToolResult = Extract<Message, { role: "toolResult" }>;
type CliToolResultBlock = Extract<CliUserContentBlock, { type: "tool_result" }>;

/**
 * The longest result text the CLI hands the model as it is, in UTF-16 code
 * units: the most `_meta["anthropic/maxResultSizeChars"]` may ask for. Every
 * pi tool asks for it (`mcpToolDefinitions`).
 */
export const MCP_MAX_RESULT_SIZE_CHARS = 500_000;

/** The longest error the CLI hands the model as it is: 10,000 plus 1,024 of slack. */
export const CLI_MAX_TOOL_ERROR_CHARS = 11_024;

/** What the CLI sends for an error with no text. */
export const CLI_EMPTY_TOOL_ERROR_TEXT = "Command failed with no output";

/** What the CLI sends for a result with no content. */
export const cliEmptyToolResultText = (claudeName: string): string =>
  `(${claudeName} completed with no output)`;

/** Text and images of a pi message, as the API takes them: empty text is left out. */
export function textAndImageBlocks(
  content: Extract<Message, { role: "user" | "toolResult" }>["content"],
): CliTextOrImageBlock[] {
  if (typeof content === "string")
    return content.length > 0 ? [{ type: "text", text: content }] : [];
  const blocks: CliTextOrImageBlock[] = [];
  for (const block of content) {
    if (block.type === "text") {
      if (block.text.length > 0) blocks.push({ type: "text", text: block.text });
    } else
      blocks.push({
        type: "image",
        source: { type: "base64", media_type: block.mimeType, data: block.data },
      });
  }
  return blocks;
}

const texts = (message: ToolResult): ReadonlyArray<string> =>
  message.content.flatMap((block) =>
    block.type === "text" && block.text.length > 0 ? [block.text] : [],
  );

/** An error's text as the CLI renders it: joined by newlines and trimmed. */
const errorText = (message: ToolResult): string => texts(message).join("\n").trim();

/**
 * True when the CLI hands this result to the model as it is, false when it
 * would shorten it or swap it for a file. Only results it takes whole are
 * answered on a held call.
 */
export const cliTakesToolResultWhole = (message: ToolResult): boolean => {
  if (message.isError) return errorText(message).length <= CLI_MAX_TOOL_ERROR_CHARS;
  if (message.content.some((block) => block.type === "image")) return true;
  const length = texts(message).reduce((sum, text) => sum + text.length, 0);
  return length <= MCP_MAX_RESULT_SIZE_CHARS;
};

const mcpContentBlock = (block: TextContent | ImageContent): McpToolResult["content"][number] =>
  block.type === "text"
    ? { type: "text", text: block.text }
    : { type: "image", data: block.data, mimeType: block.mimeType };

/**
 * pi's complete tool result, errors and images included, as the answer to a
 * held `tools/call`. Empty text is left out, as the import leaves it out;
 * with nothing left, one empty text block makes the CLI send its "no output"
 * text.
 */
export const mcpToolResultFromPi = (message: ToolResult): McpToolResult => {
  const content = message.content
    .filter((block) => block.type !== "text" || block.text.length > 0)
    .map(mcpContentBlock);
  return {
    content: content.length > 0 ? content : [{ type: "text", text: "" }],
    isError: message.isError,
  };
};

/**
 * The `tool_result` block the CLI sends the model for this result after a
 * held call answered with `mcpToolResultFromPi`, for an import to send the
 * same bytes. For a result `cliTakesToolResultWhole` refuses it is the whole
 * result, which only an import can deliver.
 */
export function cliToolResult(toolUseId: string, message: ToolResult): CliToolResultBlock {
  if (message.isError) {
    const text = errorText(message);
    return {
      type: "tool_result",
      content: text.length > 0 ? text : CLI_EMPTY_TOOL_ERROR_TEXT,
      is_error: true,
      tool_use_id: toolUseId,
    };
  }
  const content = textAndImageBlocks(message.content);
  return {
    tool_use_id: toolUseId,
    type: "tool_result",
    content:
      content.length > 0 ? content : cliEmptyToolResultText(claudeToolName(message.toolName)),
  };
}
