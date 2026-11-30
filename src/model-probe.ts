/**
 * Asks the Claude Code CLI which models the account offers.
 *
 * A short-lived CLI process, separate from the ones that serve model calls,
 * is sent one `initialize` control request; its response lists the account's
 * models; then its stdin is closed and it exits. Nothing is sent to a model,
 * so the probe spends no tokens. A refresh runs it once or twice, normally
 * once a day per machine (pi persists the result; `src/model-refresh.ts`
 * decides when), and never on the path of a model call.
 *
 * Loaded on demand by `index.ts`, like the provider runtime: importing Effect
 * at pi start would cost every session.
 */

import { type Cause, Duration, Effect, Layer, Option, Queue, Schema, Stream } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import type { CliAccountModel } from "./account-models.ts";
import {
  claudeCommand,
  claudeConfigEnvironment,
  SUBSCRIPTION_OVERRIDE_ENV_VARS,
} from "./subscription-env.ts";
import { parseCliVersion } from "./cli-requirements.ts";
import { nodeChildProcessSpawnerLayer } from "./node-platform.ts";
import { tracingLayer } from "./tracing.ts";

/** How long the CLI may take to start and answer. It answers in under a second. */
const PROBE_TIMEOUT = Duration.seconds(10);

/**
 * How long the CLI may take to exit once its stdin is closed. Claude Code
 * 2.1.332 exits about half a second after it.
 */
const PROBE_EXIT_GRACE = Duration.seconds(5);

const INITIALIZE_REQUEST_ID = "pcc-models";

/**
 * A print-mode process with no tools, no MCP servers, no settings and no
 * transcript: it only has to answer the handshake.
 */
const PROBE_ARGUMENTS: ReadonlyArray<string> = [
  "-p",
  "--input-format",
  "stream-json",
  "--output-format",
  "stream-json",
  "--verbose",
  "--strict-mcp-config",
  "--setting-sources",
  "",
  "--disable-slash-commands",
  "--no-chrome",
  "--tools",
  "",
  "--no-session-persistence",
];

/**
 * The probe's child-only environment. Subscription login only, as for every
 * launch. `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC` is deliberately absent
 * here: it turns off feature-flag fetching, and without the flags the CLI
 * reports a shorter list (4 models instead of 11 on claude 2.1.292).
 */
export const probeEnvironment = (): Record<string, string | undefined> => ({
  CLAUDE_CODE_DISABLE_CLAUDE_MDS: "1",
  CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1",
  ENABLE_CLAUDEAI_MCP_SERVERS: "false",
  DISABLE_AUTOUPDATER: "1",
  ...Object.fromEntries(SUBSCRIPTION_OVERRIDE_ENV_VARS.map((name) => [name, undefined])),
  ...claudeConfigEnvironment(),
});

const InitializeResponse = Schema.fromJsonString(
  Schema.Struct({
    type: Schema.Literal("control_response"),
    response: Schema.Struct({
      request_id: Schema.Literal(INITIALIZE_REQUEST_ID),
      subtype: Schema.String,
      response: Schema.optional(
        Schema.Struct({
          models: Schema.optional(
            Schema.Array(
              Schema.Struct({
                value: Schema.String,
                resolvedModel: Schema.optional(Schema.String),
                displayName: Schema.optional(Schema.String),
                supportsEffort: Schema.optional(Schema.Boolean),
                supportsAdaptiveThinking: Schema.optional(Schema.Boolean),
              }),
            ),
          ),
        }),
      ),
    }),
  }),
);
const decodeInitializeResponse = Schema.decodeOption(InitializeResponse);

/**
 * The account's models from one stdout line, when that line is the answer
 * to the probe's `initialize` request. Every other line is none.
 */
export const accountModelsFromLine = (
  line: string,
): Option.Option<ReadonlyArray<CliAccountModel>> =>
  decodeInitializeResponse(line.trim()).pipe(
    Option.map((envelope) =>
      envelope.response.subtype === "success" ? (envelope.response.response?.models ?? []) : [],
    ),
  );

/** The stdin line that asks the CLI for its handshake data. */
export const initializeRequestLine = (): string =>
  JSON.stringify({
    type: "control_request",
    request_id: INITIALIZE_REQUEST_ID,
    request: { subtype: "initialize" },
  }) + "\n";

/**
 * Launch a CLI process, ask it for the account's models and end it.
 *
 * Once the CLI has answered, its stdin is closed and it exits on its own,
 * within {@link PROBE_EXIT_GRACE}; only a process still running then is
 * killed. The CLI answers from its caches and refreshes them in the
 * background, and a process killed as soon as it answered never wrote what
 * it fetched, so the next probe answered from the same stale caches. The
 * span's `ended` attribute says which way the process went.
 *
 * @returns The models the CLI reported; empty when it did not answer in
 *   time, could not be started, or reported none. Never fails: the caller
 *   falls back to the list it already has. The process has ended (or been
 *   killed) when this returns.
 */
export const requestAccountModels = Effect.fn("ModelProbe.requestAccountModels", { root: true })(
  function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const outbound = yield* Queue.unbounded<string, Cause.Done>();
    const answer = Effect.gen(function* () {
      const handle = yield* spawner.spawn(
        ChildProcess.make(claudeCommand(), PROBE_ARGUMENTS, {
          extendEnv: true,
          env: probeEnvironment(),
          stdin: Stream.fromQueue(outbound).pipe(Stream.encodeText),
          // Its own process group, killed as one when the scope closes.
          detached: true,
          killSignal: "SIGKILL",
        }),
      );
      yield* Queue.offer(outbound, initializeRequestLine());
      const reported = yield* handle.stdout.pipe(
        Stream.decodeText(),
        Stream.splitLines,
        Stream.map(accountModelsFromLine),
        Stream.filter(Option.isSome),
        Stream.runHead,
        Effect.map(Option.flatten),
        Effect.timeoutOption(PROBE_TIMEOUT),
        Effect.map(Option.flatten),
      );
      if (Option.isNone(reported)) return reported;
      // End the session the way any client does, and let the CLI finish.
      yield* Queue.end(outbound);
      const exited = yield* handle.exitCode.pipe(
        Effect.timeoutOption(PROBE_EXIT_GRACE),
        Effect.orElseSucceed(() => Option.none()),
      );
      yield* Effect.annotateCurrentSpan({ ended: Option.isSome(exited) ? "exited" : "killed" });
      return reported;
    });
    const models = yield* answer.pipe(
      Effect.scoped,
      Effect.orElseSucceed(() => Option.none<ReadonlyArray<CliAccountModel>>()),
      Effect.map(Option.getOrElse((): ReadonlyArray<CliAccountModel> => [])),
    );
    yield* Effect.annotateCurrentSpan({ models: models.length });
    return models;
  },
);

/** How long `claude --version` may take. */
const VERSION_TIMEOUT = Duration.seconds(5);

/**
 * The installed CLI's version.
 *
 * @returns None when the CLI is missing, does not answer in time or prints
 *   no version. Never fails.
 */
export const requestCliVersion = Effect.fn("ModelProbe.requestCliVersion", {
  root: true,
})(function* () {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const version = yield* spawner
    .string(
      ChildProcess.make(claudeCommand(), ["--version"], {
        extendEnv: true,
        env: claudeConfigEnvironment(),
        stdin: "ignore",
        detached: false,
        killSignal: "SIGKILL",
      }),
    )
    .pipe(
      Effect.timeoutOption(VERSION_TIMEOUT),
      Effect.map(Option.flatMap(parseCliVersion)),
      Effect.orElseSucceed(() => Option.none<string>()),
    );
  yield* Effect.annotateCurrentSpan({
    version: Option.getOrElse(version, () => "none"),
  });
  return version;
});

const probeLayer = Layer.merge(nodeChildProcessSpawnerLayer, tracingLayer);

/** The installed CLI's version, for `index.ts`; undefined when there is none. */
export const probeCliVersion = (signal: AbortSignal): Promise<string | undefined> =>
  Effect.runPromise(
    requestCliVersion().pipe(Effect.map(Option.getOrUndefined), Effect.provide(probeLayer)),
    { signal },
  );

/**
 * The boundary with `index.ts`: no Effect types. Aborting `signal` ends the
 * probe and its process.
 */
export const probeAccountModels = (signal: AbortSignal): Promise<ReadonlyArray<CliAccountModel>> =>
  Effect.runPromise(requestAccountModels().pipe(Effect.provide(probeLayer)), {
    signal,
  });
