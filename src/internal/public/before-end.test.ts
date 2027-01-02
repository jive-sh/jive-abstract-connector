import { describe, expect, test } from "bun:test";
import { Effect, Option } from "effect";
import { refusedBecause } from "./answers";
import { endForDisconnect } from "./before-end";
import { bindingOf } from "./core-engine";
import type { SealedConnectionRecord } from "./ports";
import { sealCredential } from "./sealing";
import type { SystemFailure } from "./system";

const key = Option.some(`1:${btoa(String.fromCharCode(...new Uint8Array(32).fill(7)))}`);
const system = "sample";
const organization = "org";
const connection = "account.sample";
const failure = (message: string): SystemFailure => ({ _tag: "SystemFailure", message, maybeCode: Option.none() });

async function snapshot(token: string): Promise<SealedConnectionRecord> {
  const sealed = await sealCredential(key, `blob:${token}`, bindingOf(organization, system));
  if (typeof sealed === "string") throw new Error(sealed);
  return { ...sealed, organization, shared: false, maybeExpiresAt: Option.none(), refreshable: false };
}

function fixture() {
  const calls: Array<string> = [];
  const credentials = {
    system,
    maybeConnectionKey: () => {
      calls.push("open");
      return key;
    },
    tokenOf: (blob: string) => blob.slice("blob:".length),
    secretsOf: (token: string) => [token],
    end({ token }: { readonly token: string }): Effect.Effect<void, SystemFailure> {
      return Effect.sync(() => {
        calls.push(`end ${this.system} ${token}`);
      });
    },
  };
  const recordCleanup = Option.some(() =>
    Effect.sync(() => {
      calls.push("cleanup");
    }),
  );
  return { calls, credentials, recordCleanup };
}

describe("endForDisconnect", () => {
  test("awaits cleanup and ends only the original credential when another sign-in replaces it", async () => {
    const { calls, credentials } = fixture();
    const signIn = { current: await snapshot("original") };
    const replacement = await snapshot("replacement");
    const result = await endForDisconnect<string>({
      connection,
      get read() {
        return signIn.current;
      },
      credentials,
      maybeBeforeEnd: Option.some(({ connection: id, token }) =>
        Effect.gen(function* () {
          calls.push(`cleanup ${id} ${token}`);
          signIn.current = yield* Effect.promise(() => Promise.resolve(replacement));
          calls.push("cleanup complete");
        }),
      ),
    });
    expect(result).toEqual({ status: "ended" });
    expect(signIn.current).toBe(replacement);
    expect(calls).toEqual(["open", "cleanup account.sample original", "cleanup complete", "end sample original"]);
  });

  test("shared detach skips opening, cleanup and revocation", async () => {
    const { calls, credentials, recordCleanup } = fixture();
    const read = { ...(await snapshot("shared")), shared: true };
    const result = await endForDisconnect({
      connection,
      read,
      credentials,
      maybeBeforeEnd: recordCleanup,
    });
    expect(result).toEqual({ status: "shared" });
    expect(calls).toEqual([]);
  });

  test("revokes without a cleanup hook", async () => {
    const { calls, credentials } = fixture();
    const read = await snapshot("original");
    expect(await endForDisconnect({ connection, read, credentials, maybeBeforeEnd: Option.none() })).toEqual({ status: "ended" });
    expect(calls).toEqual(["open", "end sample original"]);
  });

  test.each([
    { name: "typed failure", fail: () => Effect.fail(failure("private cleanup detail")) },
    { name: "defect", fail: () => Effect.die("private cleanup detail") },
    {
      name: "synchronous throw",
      fail: () => {
        throw new Error("private cleanup detail");
      },
    },
  ])("still revokes and discards all cleanup details after a $name", async ({ fail }) => {
    const { calls, credentials } = fixture();
    const result = await endForDisconnect({
      connection,
      read: await snapshot("original"),
      credentials,
      maybeBeforeEnd: Option.some(() => {
        calls.push("cleanup");
        return fail();
      }),
    });
    expect(result).toEqual({ status: "ended" });
    expect(calls).toEqual(["open", "cleanup", "end sample original"]);
  });

  test("a refusal keeps the original eligible for a fresh cleanup and revocation attempt", async () => {
    const { calls, credentials, recordCleanup: maybeBeforeEnd } = fixture();
    const read = await snapshot("original");
    const refused = await endForDisconnect({
      connection,
      read,
      maybeBeforeEnd,
      credentials: {
        ...credentials,
        end({ token }: { readonly token: string }): Effect.Effect<void, SystemFailure> {
          calls.push(`refused ${token}`);
          return Effect.fail(failure("retry later"));
        },
      },
    });
    expect(refused).toEqual(refusedBecause("retry later"));
    expect(await endForDisconnect({ connection, read, credentials, maybeBeforeEnd })).toEqual({ status: "ended" });
    expect(calls).toEqual(["open", "cleanup", "refused original", "open", "cleanup", "end sample original"]);
  });

  test("a secret in a revocation refusal stays hidden even after cleanup fails", async () => {
    const { credentials } = fixture();
    const result = await endForDisconnect({
      connection,
      read: await snapshot("original"),
      maybeBeforeEnd: Option.some(() => Effect.fail(failure("private cleanup detail"))),
      credentials: {
        ...credentials,
        end({ token }: { readonly token: string }): Effect.Effect<void, SystemFailure> {
          return Effect.fail(failure(`provider echoed ${token}`));
        },
      },
    });
    expect(result).toEqual(refusedBecause("ending the sign-in failed"));
  });

  test("an unreadable snapshot is distinct from a revocation refusal and invokes neither hook", async () => {
    const { calls, credentials, recordCleanup } = fixture();
    const read = { ...(await snapshot("original")), keyVersion: 2 };
    const result = await endForDisconnect({
      connection,
      read,
      credentials,
      maybeBeforeEnd: recordCleanup,
    });
    expect(result).toEqual({ status: "unreadable", refusal: refusedBecause("the credential is sealed under another version of CONNECTION_KEY") });
    expect(calls).toEqual(["open"]);
  });
});
