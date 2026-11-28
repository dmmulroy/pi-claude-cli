import { describe, expect, it } from "vite-plus/test";
import { traceCacheReport } from "../scripts/trace/trace-cache";
import { foldTraceRecords, parseTraceRecords } from "../scripts/trace/trace-model";

let spanSeq = 0;
const record = (fields: Record<string, unknown>) => JSON.stringify({ traceId: "t", ...fields });

/** A process span, its requests, and the episode that links it to a pi session. */
const process = (
  session: string,
  requests: ReadonlyArray<{
    readonly atMs: number;
    readonly read: number;
    readonly write: number;
    readonly messages: string;
    readonly system?: string;
  }>,
): ReadonlyArray<string> => {
  const processId = `p${++spanSeq}`;
  const first = requests[0]?.atMs ?? 0;
  return [
    record({
      kind: "start",
      name: "ClaudeProcess",
      spanId: processId,
      parentSpanId: null,
      pid: 1,
      timeMs: first - 10,
      links: [],
    }),
    record({
      kind: "end",
      name: "episode",
      spanId: `e${spanSeq}`,
      parentSpanId: null,
      pid: 1,
      timeMs: first,
      durMs: 1,
      status: "ok",
      error: null,
      attributes: { piSession: session },
      links: [{ traceId: "t", spanId: processId }],
    }),
    ...requests.map((request, index) =>
      record({
        kind: "end",
        name: "TurnRelay.request",
        spanId: `${processId}-r${index}`,
        parentSpanId: processId,
        pid: 1,
        timeMs: request.atMs,
        durMs: 1,
        status: "ok",
        error: null,
        attributes: {
          "usage.input": 4,
          "usage.cacheRead": request.read,
          "usage.cacheWrite": request.write,
          "layout.messages": request.messages,
          "layout.system": request.system ?? "s0",
          "layout.tools": "t0",
          "layout.model": "m",
          "layout.thinking": "adaptive",
          rewrite: "moved",
        },
        links: [],
      }),
    ),
  ];
};

const report = (lines: ReadonlyArray<string>) =>
  traceCacheReport(foldTraceRecords(parseTraceRecords(lines.join("\n"))));

describe("traceCacheReport", () => {
  it("finds a fresh process that missed what the session's last one cached", () => {
    const { breaks, requests } = report([
      ...process("s1", [
        { atMs: 1_000, read: 0, write: 50_000, messages: "u:a" },
        { atMs: 2_000, read: 50_000, write: 10_000, messages: "u:a,a:b,u:c" },
      ]),
      // A fresh process whose import renders message 2 differently.
      ...process("s1", [{ atMs: 3_000, read: 10_000, write: 60_000, messages: "u:a,a:b,u:X,a:d" }]),
    ]);
    expect(requests).toBe(3);
    expect(breaks).toHaveLength(1);
    expect(breaks[0]).toMatchObject({
      kind: "across",
      expected: 60_000,
      firstDifference: 2,
      expired: false,
      changes: [],
    });
  });

  it("does not count a request that read what was cached, or another session's", () => {
    const { breaks } = report([
      ...process("s1", [
        { atMs: 1_000, read: 0, write: 50_000, messages: "u:a" },
        { atMs: 2_000, read: 50_000, write: 1_000, messages: "u:a,a:b,u:c" },
      ]),
      ...process("s2", [{ atMs: 2_500, read: 0, write: 40_000, messages: "u:z" }]),
      ...process("s1", [{ atMs: 3_000, read: 51_000, write: 500, messages: "u:a,a:b,u:c,a:d" }]),
    ]);
    expect(breaks).toEqual([]);
  });

  it("marks a miss after the cache's lifetime as expired and names what changed", () => {
    const { breaks } = report([
      ...process("s1", [
        { atMs: 0, read: 0, write: 50_000, messages: "u:a" },
        { atMs: 2 * 60 * 60 * 1000, read: 0, write: 50_000, messages: "u:a", system: "s1" },
      ]),
    ]);
    expect(breaks).toHaveLength(1);
    expect(breaks[0]).toMatchObject({ kind: "within", expired: true, changes: ["system"] });
  });
});
