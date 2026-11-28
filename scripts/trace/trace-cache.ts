/**
 * Prompt cache breaks in a trace: the analysis behind `trace cache`.
 *
 * Every relayed Messages request is a `TurnRelay.request` span under its
 * `ClaudeProcess`, with the API's usage and the request's layout: one hash
 * per message (`layout.messages`), per system block and over the tools
 * (`src/turn-relay.ts`). A request should read from the cache what the one
 * before it in the same conversation read and wrote. When it reads well
 * under that, the cache was missed, and comparing the two layouts shows the
 * first message that differed.
 *
 * The conversation is the pi session: requests of one process, then those
 * of the next process the session got (a fresh process imports pi's history
 * and should read the same prefix). An episode links the process it used,
 * which is how a process is tied to its session.
 *
 * Pure.
 */

import { Option } from "effect";
import { readTraceAttribute, type TraceModel, type TraceSpan } from "./trace-model.ts";

/** One relayed Messages request, as the cache sees it. */
export interface CacheRequest {
  readonly span: TraceSpan;
  /** The `ClaudeProcess` span the request ran under. */
  readonly process: string;
  readonly piSession: Option.Option<string>;
  readonly atMs: number;
  readonly cacheRead: number;
  readonly cacheWrite: number;
  readonly input: number;
  readonly messages: ReadonlyArray<string>;
  readonly system: string;
  readonly tools: string;
  readonly model: string;
  readonly thinking: string;
  readonly rewrite: string;
}

/** What of the request, besides its messages, differs from the one before. */
export type CacheBreakChange = "system" | "tools" | "model" | "thinking";

/** A request that read much less from the cache than the one before it left there. */
export interface CacheBreak {
  /** `within` one process, or `across` to the session's next process. */
  readonly kind: "within" | "across";
  readonly request: CacheRequest;
  readonly previous: CacheRequest;
  readonly gapMs: number;
  /** What the previous request read plus wrote: the prefix it left cached. */
  readonly expected: number;
  /** True when the gap outlived the cache's lifetime: a miss by design. */
  readonly expired: boolean;
  /** The first message whose hash differs, or the shorter length. */
  readonly firstDifference: number;
  readonly changes: ReadonlyArray<CacheBreakChange>;
}

/** Every request of a trace, and where the cache was missed. */
export interface CacheReport {
  readonly requests: number;
  readonly input: number;
  readonly cacheRead: number;
  readonly cacheWrite: number;
  readonly breaks: ReadonlyArray<CacheBreak>;
}

export interface CacheReportOptions {
  /** A miss is reading under this share of the expected prefix. */
  readonly threshold: number;
  /** Prefixes shorter than this are not counted: the API may not cache them. */
  readonly minPrefix: number;
  /** The cache's lifetime: Claude Code writes it with a one-hour TTL. */
  readonly ttlMs: number;
}

export const DEFAULT_CACHE_REPORT_OPTIONS: CacheReportOptions = {
  threshold: 0.9,
  minPrefix: 4096,
  ttlMs: 60 * 60 * 1000,
};

const numberAttribute = (span: TraceSpan, key: string): number => {
  const value = span.attributes[key];
  return typeof value === "number" ? value : 0;
};

const textAttribute = (span: TraceSpan, key: string): string =>
  Option.getOrElse(readTraceAttribute(span, key), () => "");

/** The pi session of each process, from the episodes that link it. */
const sessionsOfProcesses = (model: TraceModel): ReadonlyMap<string, string> => {
  const sessions = new Map<string, string>();
  for (const span of model.spans) {
    if (span.name !== "episode") continue;
    const session = readTraceAttribute(span, "piSession");
    if (Option.isNone(session) || session.value === "none") continue;
    for (const link of span.links)
      if (!sessions.has(link.spanId)) sessions.set(link.spanId, session.value);
  }
  return sessions;
};

/** Every relayed request that got usage back, by time. */
export const cacheRequests = (model: TraceModel): ReadonlyArray<CacheRequest> => {
  const sessions = sessionsOfProcesses(model);
  return model.spans
    .filter(
      (span) =>
        span.name === "TurnRelay.request" &&
        "usage.cacheRead" in span.attributes &&
        Option.isSome(span.parentSpanId),
    )
    .map((span) => {
      const process = Option.getOrElse(span.parentSpanId, () => "");
      const messages = textAttribute(span, "layout.messages");
      return {
        span,
        process,
        piSession: Option.fromUndefinedOr(sessions.get(process)),
        atMs: Option.match(span.end, { onNone: () => span.startMs, onSome: (end) => end.endMs }),
        cacheRead: numberAttribute(span, "usage.cacheRead"),
        cacheWrite: numberAttribute(span, "usage.cacheWrite"),
        input: numberAttribute(span, "usage.input"),
        messages: messages.length > 0 ? messages.split(",") : [],
        system: textAttribute(span, "layout.system"),
        tools: textAttribute(span, "layout.tools"),
        model: textAttribute(span, "layout.model"),
        thinking: textAttribute(span, "layout.thinking"),
        rewrite: textAttribute(span, "rewrite"),
      };
    })
    .sort((a, b) => a.atMs - b.atMs);
};

const firstDifference = (a: ReadonlyArray<string>, b: ReadonlyArray<string>): number => {
  const shorter = Math.min(a.length, b.length);
  for (let index = 0; index < shorter; index++) if (a[index] !== b[index]) return index;
  return shorter;
};

const CHANGE_KEYS = ["system", "tools", "model", "thinking"] as const;

/** The trace's cache use, and each request that missed what was cached for it. */
export const traceCacheReport = (
  model: TraceModel,
  options: CacheReportOptions = DEFAULT_CACHE_REPORT_OPTIONS,
): CacheReport => {
  const requests = cacheRequests(model);
  /** The conversation a request belongs to: its pi session, else its process. */
  const conversation = (request: CacheRequest) =>
    Option.getOrElse(request.piSession, () => `process:${request.process}`);
  const latest = new Map<string, CacheRequest>();
  const breaks: Array<CacheBreak> = [];
  for (const request of requests) {
    const key = conversation(request);
    const previous = latest.get(key);
    latest.set(key, request);
    if (previous === undefined) continue;
    const expected = previous.cacheRead + previous.cacheWrite;
    if (expected < options.minPrefix || request.cacheRead >= expected * options.threshold) continue;
    const gapMs = request.atMs - previous.atMs;
    breaks.push({
      kind: previous.process === request.process ? "within" : "across",
      request,
      previous,
      gapMs,
      expected,
      expired: gapMs > options.ttlMs,
      firstDifference: firstDifference(previous.messages, request.messages),
      changes: CHANGE_KEYS.filter((key) => previous[key] !== request[key]),
    });
  }
  const sum = (pick: (request: CacheRequest) => number) =>
    requests.reduce((total, request) => total + pick(request), 0);
  return {
    requests: requests.length,
    input: sum((request) => request.input),
    cacheRead: sum((request) => request.cacheRead),
    cacheWrite: sum((request) => request.cacheWrite),
    breaks,
  };
};
