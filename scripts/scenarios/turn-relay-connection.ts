import { deepEqual, equal, match } from "node:assert/strict";
import { globalAgent } from "node:https";
import { Socket, type TcpNetConnectOpts } from "node:net";
import { mock } from "node:test";
import { Effect, Queue } from "effect";
import { startTurnRelay } from "../../src/turn-relay.ts";

const program = Effect.gen(function* () {
  const relay = yield* startTurnRelay({
    label: "connection-failure",
    dumpRoot: undefined,
    rewrite: true,
  });
  let attemptTimeout: number | undefined;
  const connect = mock.method(
    globalAgent,
    "createConnection",
    (options: Pick<TcpNetConnectOpts, "autoSelectFamilyAttemptTimeout">) => {
      attemptTimeout = options.autoSelectFamilyAttemptTimeout;
      const socket = new Socket();
      const failure = new AggregateError([
        Object.assign(new Error("private address or credential"), { code: "ETIMEDOUT" }),
        Object.assign(new Error("private address or credential"), { code: "EHOSTUNREACH" }),
      ]);
      queueMicrotask(() => socket.destroy(failure));
      return socket;
    },
  );
  yield* Effect.addFinalizer(() => Effect.sync(() => connect.mock.restore()));

  const response = yield* Effect.promise(() =>
    fetch(`${relay.baseUrl}/v1/messages`, { method: "POST", body: "{}" }),
  );
  equal(response.status, 502);
  const body = yield* Effect.promise(() => response.text());
  match(body, /The pi-claude-cli relay could not reach api\.anthropic\.com/);
  equal(response.headers.get("content-type"), "application/json");
  equal(body.includes("private address or credential"), false);
  const record = yield* Queue.take(relay.records);
  deepEqual(
    [record.status, record.failure, record.responseBytes],
    [502, "ETIMEDOUT, EHOSTUNREACH", Buffer.byteLength(body)],
  );
  equal(attemptTimeout, 1_000);
  equal(connect.mock.callCount(), 1);
});

await Effect.runPromise(program.pipe(Effect.scoped, Effect.timeout("5 seconds")));
