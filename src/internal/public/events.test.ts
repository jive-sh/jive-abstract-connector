import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { v } from "convex/values";
import { Array as Arr, Effect, Option, Record, Result, Schema } from "effect";
import {
  defineResourceProvider,
  defineResourceType,
  ResourceProviderManifestSchema,
  segmentedId,
  validateResourceProvider,
  type ResourceEvent,
} from "jive-abstract-resource-provider";
import { action, CONNECTION_KEY, ORGANIZATION, query, startBackend } from "../../testing/backend";
import { failure, untyped } from "../../testing/sample/system";
import { defineConnector } from "./connector";
import { checkPolledEventsAgainstConnector, PollingConnectorSchema } from "./polled-events";
import { signInExpired, type PolledResource, type SystemError, type SystemPollEventsResult, type SystemWebhookResult } from "./system";
import { connectionTables } from "./tables";

const repoId = segmentedId({
  parts: [
    { name: "organization", allowed: /^[A-Za-z0-9-]+$/ },
    { name: "name", allowed: /^[A-Za-z0-9._-]+$/ },
  ],
  ignoresCase: true,
  reach: "organization",
});

const gitEventsProvider = defineResourceProvider({
  kind: "git-host",
  resourceTypes: {
    repository: defineResourceType({
      module: "repositories",
      label: "Repositories",
      description: "Git repositories with inbound events",
      spec: v.object({ organization: v.string(), name: v.string() }),
      resource: v.object({ id: v.string(), name: v.string() }),
      changes: v.object({ name: v.optional(v.string()) }),
      parent: v.object({ organization: v.string() }),
      id: repoId,
      createdIn: {
        id: repoId,
        readId: ({ organization, name }) => repoId.fromParts({ organization, name }),
        write: (spec, { parts }) => ({ ...spec, organization: parts.organization, name: parts.name }),
      },
      listedIn: "everything",
      idAfterChanges: () => "unchanged",
      permissions: ["read", "write"],
      requires: { create: "write", get: "read", list: "read", update: "write", remove: "write" },
      operations: {},
      events: {
        "pull_request.opened": {
          description: "A pull request was opened",
          payload: v.object({
            number: v.number(),
            title: v.string(),
            author: v.string(),
            draft: v.optional(v.boolean()),
          }),
        },
        push: {
          description: "Commits were pushed to a branch",
          payload: v.object({
            ref: v.string(),
            headSha: v.string(),
          }),
        },
      },
    }),
    // A second type, which no connection here enables.
    tag: defineResourceType({
      module: "tags",
      label: "Tags",
      description: "Tags of a repository",
      spec: v.object({ organization: v.string(), name: v.string() }),
      resource: v.object({ id: v.string(), name: v.string() }),
      changes: v.object({}),
      parent: v.object({ organization: v.string() }),
      id: repoId,
      createdIn: {
        id: repoId,
        readId: ({ organization, name }) => repoId.fromParts({ organization, name }),
        write: (spec, { parts }) => ({ ...spec, organization: parts.organization, name: parts.name }),
      },
      listedIn: "everything",
      idAfterChanges: () => "unchanged",
      permissions: ["read"],
      requires: { create: "read", get: "read", list: "read", update: "read", remove: "read" },
      operations: {},
    }),
  },
});

const REPO_REF = { provider: "git-host", resourceType: "repository" };
/** Repositories a poll asks about, in the reach ("acme") every connection here has. */
const APP = { ...REPO_REF, instance: "acme/app" };
const SITE = { ...REPO_REF, instance: "acme/site" };

async function hmacSha256Hex(secret: string, body: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const signature = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(body));
  return Array.from(new Uint8Array(signature), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

let maybePreviousKey = Option.none<string>();
beforeEach(() => {
  maybePreviousKey = Option.fromUndefinedOr(process.env["CONNECTION_KEY"]);
  process.env["CONNECTION_KEY"] = CONNECTION_KEY;
});
afterEach(() => {
  if (Option.isSome(maybePreviousKey)) process.env["CONNECTION_KEY"] = maybePreviousKey.value;
  else delete process.env["CONNECTION_KEY"];
});

type ReceiveHandler = {
  readonly receiveWebhook: (input: {
    readonly organization: string;
    readonly headers: Readonly<Record<string, string>>;
    readonly body: string;
    readonly maybeConnectionId: Option.Option<string>;
    readonly maybeSecret: Option.Option<string>;
  }) => Effect.Effect<SystemWebhookResult, SystemError>;
};
type PollHandler = {
  readonly pollEvents: (input: {
    readonly token: string;
    readonly maybeInstances: Option.Option<ReadonlyArray<PolledResource>>;
    readonly maybeCursor: Option.Option<string>;
  }) => Effect.Effect<SystemPollEventsResult, SystemError>;
};

function makeEventConnector(
  handlers: Record<never, never> | ReceiveHandler | PollHandler | (ReceiveHandler & PollHandler),
  options: { readonly resolvesRepositories: boolean } = { resolvesRepositories: false },
) {
  return defineConnector({
    providers: [gitEventsProvider],
    system: {
      system: "github",
      refusals: {},
      setupSteps: [],
      legacyResources: [REPO_REF],
      credentialFor: () => ({ request: { scopes: ["repo"], parameters: {} }, warning: "Can access repositories." }),
      tokenOf: (blob): string => blob,
      secretsOf: (token: string) => [token],
      exchange: ({ blob }) =>
        Effect.succeed({
          account: { id: "acct-1", name: "octocat" },
          credential: { blob, maybeExpiresAt: Option.none(), refreshable: false },
          covers: [REPO_REF],
        }),
      refresh: () => Effect.fail(failure("no refresh")),
      end: () => Effect.void,
      issue: () => Effect.succeed({ status: "unavailable", reason: "none" }),
      resources: {
        repository: {
          create: ({ spec }) => Effect.succeed({ status: "ready", resource: { id: `${spec.organization}/${spec.name}`, name: spec.name } }),
          get: ({ id }) => Effect.succeed({ status: "found", resource: { id, name: id } }),
          list: () => Effect.succeed([]),
          update: ({ id }) => Effect.succeed({ status: "ready", resource: { id, name: id } }),
          remove: () => Effect.succeed({ status: "removed" as const }),
          ...(options.resolvesRepositories ? { resolve: () => Effect.succeed({ status: "resolved" as const, immutableId: "R_kgDOapp" }) } : {}),
        },
        tag: {
          create: ({ spec }) => Effect.succeed({ status: "ready", resource: { id: `${spec.organization}/${spec.name}`, name: spec.name } }),
          get: ({ id }) => Effect.succeed({ status: "found", resource: { id, name: id } }),
          list: () => Effect.succeed([]),
          update: ({ id }) => Effect.succeed({ status: "ready", resource: { id, name: id } }),
          remove: () => Effect.succeed({ status: "removed" as const }),
        },
      },
      ...handlers,
    },
    requireAccountActivation: () => false,
  });
}

describe("connection.schema with resource type events", () => {
  test("serializes declared resource type events matching validateResourceProvider", async () => {
    const connector = makeEventConnector({});
    const t = startBackend({ "/convex/connection.ts": async () => connector.connection });
    const result = await t.query(query("connection:schema"), {});
    const manifest = Result.getOrThrow(
      validateResourceProvider({
        provider: gitEventsProvider,
        exportName: "gitEventsProvider",
        packageName: "jive-resource-provider-git-host",
        maybeConfiguredKind: Option.none(),
      }),
    );
    const encoded = Schema.encodeSync(ResourceProviderManifestSchema)(manifest).resourceTypes;
    expect(result).toEqual([{ provider: "git-host", resourceTypes: encoded }]);
  });
});

describe("defineConnector events.receive", () => {
  test("verifies symmetric HMAC inside receiveWebhook, validates declared events, and canonicalizes instance ids", async () => {
    const receivedInputs: Array<unknown> = [];
    const connector = makeEventConnector({
      receiveWebhook: ({ organization, headers, body, maybeConnectionId, maybeSecret }) =>
        Effect.gen(function* () {
          receivedInputs.push({
            organization,
            connectionId: Option.getOrElse(maybeConnectionId, () => "none"),
            hasSecret: Option.isSome(maybeSecret),
          });
          if (Option.isNone(maybeSecret)) {
            return { status: "refused", reason: "missing webhook signing secret" };
          }
          const expected = `sha256=${yield* Effect.promise(() => hmacSha256Hex(maybeSecret.value, body))}`;
          if (!Option.contains(Record.get(headers, "x-hub-signature-256"), expected)) {
            return { status: "refused", reason: "invalid webhook HMAC signature" };
          }
          if (Option.contains(Record.get(headers, "x-github-event"), "star")) {
            return { status: "ignored", reason: "star events are not mapped" };
          }
          const parsed = Schema.decodeUnknownSync(
            Schema.fromJsonString(Schema.Struct({ repo: Schema.String, number: Schema.Number, title: Schema.String, author: Schema.String })),
          )(body);
          return {
            status: "received",
            events: [
              {
                provider: "git-host",
                resourceType: "repository",
                instance: parsed.repo,
                eventType: "pull_request.opened",
                eventId: Option.getOrElse(Record.get(headers, "x-github-delivery"), () => "evt-1"),
                occurredAt: 1_767_120_000_000,
                payload: { number: parsed.number, title: parsed.title, author: parsed.author, draft: false },
              },
            ],
          };
        }),
    });

    const t = startBackend({
      "/convex/connection.ts": async () => connector.connection,
      "/convex/events.ts": async () => connector.events,
    });

    const secret = "whsec_super_secret_hmac_key";
    const body = JSON.stringify({ repo: "Acme/Site", number: 42, title: "Add webhooks", author: "alex" });
    const sig = `sha256=${await hmacSha256Hex(secret, body)}`;

    const accepted = await t.action(action("events:receive"), {
      organization: "org-1",
      headers: { "x-hub-signature-256": sig, "x-github-event": "pull_request", "x-github-delivery": "deliv-1" },
      body,
      connectionId: "conn-42",
      secret,
    });
    expect(accepted).toEqual({
      status: "received",
      events: [
        {
          provider: "git-host",
          resourceType: "repository",
          instance: "acme/site",
          eventType: "pull_request.opened",
          eventId: "deliv-1",
          occurredAt: 1_767_120_000_000,
          payload: { number: 42, title: "Add webhooks", author: "alex", draft: false },
        },
      ],
    });
    expect(receivedInputs).toEqual([{ organization: "org-1", connectionId: "conn-42", hasSecret: true }]);

    // Invalid HMAC is refused cleanly.
    expect(
      await t.action(action("events:receive"), {
        organization: "org-1",
        headers: { "x-hub-signature-256": "sha256=deadbeef", "x-github-event": "pull_request" },
        body,
        secret,
      }),
    ).toEqual({ status: "refused", reason: "invalid webhook HMAC signature" });

    // Ignored event passes cleanly.
    expect(
      await t.action(action("events:receive"), {
        organization: "org-1",
        headers: { "x-hub-signature-256": sig, "x-github-event": "star" },
        body,
        secret,
      }),
    ).toEqual({ status: "ignored", reason: "star events are not mapped" });
  });

  test("rejects undeclared providers, resource types, event types, invalid instance ids, and invalid payloads", async () => {
    let nextEvent: ResourceEvent = {
      provider: "git-host",
      resourceType: "repository",
      instance: "acme/site",
      eventType: "pull_request.opened",
      eventId: "evt-1",
      occurredAt: 1_767_120_000_000,
      payload: { number: 1, title: "t", author: "a" },
    };
    const connector = makeEventConnector({
      receiveWebhook: () => Effect.succeed({ status: "received", events: [nextEvent] }),
    });
    const t = startBackend({
      "/convex/connection.ts": async () => connector.connection,
      "/convex/events.ts": async () => connector.events,
    });

    const send = () => t.action(action("events:receive"), { organization: "org-1", headers: {}, body: "{}" });

    nextEvent = { ...nextEvent, provider: "other-provider" };
    expect(await send()).toEqual({ status: "refused", reason: 'undeclared event resource type "other-provider.repository"' });

    nextEvent = { ...nextEvent, provider: "git-host", resourceType: "organization" };
    expect(await send()).toEqual({ status: "refused", reason: 'undeclared event resource type "git-host.organization"' });

    nextEvent = { ...nextEvent, resourceType: "repository", eventType: "repository.deleted" };
    expect(await send()).toEqual({ status: "refused", reason: 'undeclared event "repository.deleted" on "git-host.repository"' });

    nextEvent = { ...nextEvent, eventType: "pull_request.opened", instance: "../bad/id" };
    expect(await send()).toEqual({ status: "refused", reason: 'invalid repository instance id for event "pull_request.opened"' });

    nextEvent = { ...nextEvent, instance: "acme/site", payload: { number: "not-a-number", title: "t", author: "a" } };
    expect(await send()).toEqual({ status: "refused", reason: 'invalid payload for event "pull_request.opened" on "git-host.repository"' });

    nextEvent = { ...nextEvent, payload: { number: 1, title: "t", author: "a", extraField: true } };
    expect(await send()).toEqual({ status: "refused", reason: 'invalid payload for event "pull_request.opened" on "git-host.repository"' });

    nextEvent = { ...nextEvent, payload: { number: 1, title: "t", author: "a" }, eventId: "   " };
    expect(await send()).toEqual({ status: "refused", reason: "emitted event must have a non-empty eventId" });
  });

  test("scrubs webhook secrets and connection token secrets from emitted events, refusals, and failures", async () => {
    const tokenSecret = "ghp_secret_connection_token_999";
    const webhookSecret = "whsec_webhook_signing_secret_888";
    let mode: "payloadSecret" | "payloadToken" | "refusedSecret" | "failureToken" = "payloadSecret";

    const connector = makeEventConnector({
      receiveWebhook: () => {
        if (mode === "payloadSecret") {
          return Effect.succeed({
            status: "received",
            events: [
              {
                provider: "git-host",
                resourceType: "repository",
                instance: "acme/site",
                eventType: "push",
                eventId: "e1",
                occurredAt: 1000,
                payload: { ref: "refs/heads/main", headSha: webhookSecret },
              },
            ],
          });
        }
        if (mode === "payloadToken") {
          return Effect.succeed({
            status: "received",
            events: [
              {
                provider: "git-host",
                resourceType: "repository",
                instance: "acme/site",
                eventType: "push",
                eventId: "e2",
                occurredAt: 1000,
                payload: { ref: "refs/heads/main", headSha: tokenSecret },
              },
            ],
          });
        }
        if (mode === "refusedSecret") {
          return Effect.succeed({ status: "refused", reason: `bad signature for ${webhookSecret}` });
        }
        return Effect.fail(failure(`API failed with token ${tokenSecret}`));
      },
    });

    const t = startBackend({
      "/convex/connection.ts": async () => connector.connection,
      "/convex/events.ts": async () => connector.events,
    });
    const connected = Schema.decodeUnknownSync(Schema.Struct({ status: Schema.Literal("connected"), connection: Schema.String }))(
      await t.action(action("connection:connect"), {
        organization: "org",
        reach: ["acme"],
        blob: tokenSecret,
        requested: [REPO_REF],
      }),
    );

    for (const nextMode of ["payloadSecret", "payloadToken", "refusedSecret", "failureToken"] as const) {
      mode = nextMode;
      const result = await t.action(action("events:receive"), {
        organization: "org",
        headers: {},
        body: "{}",
        connectionId: connected.connection,
        secret: webhookSecret,
      });
      expect(result).toMatchObject({ status: "refused" });
      expect(JSON.stringify(result)).not.toContain(webhookSecret);
      expect(JSON.stringify(result)).not.toContain(tokenSecret);
    }
  });

  test("refuses cleanly when the system does not implement receiveWebhook", async () => {
    const connector = makeEventConnector({});
    const t = startBackend({
      "/convex/connection.ts": async () => connector.connection,
      "/convex/events.ts": async () => connector.events,
    });
    expect(await t.action(action("events:receive"), { organization: "org", headers: {}, body: "{}" })).toEqual({
      status: "refused",
      reason: "github does not support webhook event reception",
    });
  });
});

describe("a connector's polledEvents", () => {
  test("are checked against the connector defineConnector builds: its providers' events and whether its system polls", () => {
    const push = { provider: "git-host", resourceType: "repository", eventType: "push" };
    const polledEvents = [push];
    const polling = Schema.decodeUnknownSync(PollingConnectorSchema)(
      makeEventConnector({ pollEvents: () => Effect.succeed({ status: "polled", events: [], maybeNextCursor: Option.none() }) }),
    );
    expect(polling.pollsEvents).toBe(true);
    expect(checkPolledEventsAgainstConnector({ ...polling, polledEvents })).toEqual(Result.void);
    expect(checkPolledEventsAgainstConnector({ ...polling, polledEvents: [{ ...push, eventType: "release" }] })).toEqual(
      Result.fail('polledEvents names git-host.repository release, but "git-host.repository" declares no event "release"'),
    );

    const notPolling = Schema.decodeUnknownSync(PollingConnectorSchema)(makeEventConnector({}));
    expect(notPolling.pollsEvents).toBe(false);
    expect(Result.isFailure(checkPolledEventsAgainstConnector({ ...notPolling, polledEvents }))).toBe(true);
  });
});

describe("defineConnector events.poll", () => {
  test("opens the connection credential, forwards maybeCursor, validates events, and encodes nextCursor", async () => {
    const seenCalls: Array<{ readonly token: string; readonly cursor: string }> = [];
    const connector = makeEventConnector({
      pollEvents: ({ token, maybeCursor }) => {
        seenCalls.push({ token, cursor: Option.getOrElse(maybeCursor, () => "<none>") });
        return Effect.succeed({
          status: "polled",
          events: [
            {
              provider: "git-host",
              resourceType: "repository",
              instance: "Acme/App",
              eventType: "push",
              eventId: "poll-evt-1",
              occurredAt: 1_767_120_001_000,
              payload: { ref: "refs/heads/main", headSha: "abc123" },
            },
          ],
          maybeNextCursor: Option.isNone(maybeCursor) ? Option.some("cursor-2") : Option.none(),
          hasMore: Option.isNone(maybeCursor),
        });
      },
    });

    const t = startBackend({
      "/convex/connection.ts": async () => connector.connection,
      "/convex/events.ts": async () => connector.events,
    });
    const connected = Schema.decodeUnknownSync(Schema.Struct({ status: Schema.Literal("connected"), connection: Schema.String }))(
      await t.action(action("connection:connect"), {
        organization: "org",
        reach: ["acme"],
        blob: "ghp_poll_token_123",
        requested: [REPO_REF],
      }),
    );

    // Another organization is refused without calling pollEvents.
    expect(
      await t.action(action("events:poll"), {
        connection: connected.connection,
        organization: "other-org",
        instances: [APP],
      }),
    ).toEqual({ status: "refused", reason: "the connection doesn't exist" });
    expect(seenCalls).toEqual([]);

    const firstPage = await t.action(action("events:poll"), {
      connection: connected.connection,
      organization: ORGANIZATION,
      instances: [APP],
    });
    expect(firstPage).toEqual({
      status: "polled",
      events: [
        {
          provider: "git-host",
          resourceType: "repository",
          instance: "acme/app",
          eventType: "push",
          eventId: "poll-evt-1",
          occurredAt: 1_767_120_001_000,
          payload: { ref: "refs/heads/main", headSha: "abc123" },
        },
      ],
      nextCursor: "cursor-2",
      hasMore: true,
    });

    const secondPage = await t.action(action("events:poll"), {
      connection: connected.connection,
      organization: ORGANIZATION,
      instances: [APP],
      cursor: "cursor-2",
    });
    expect(secondPage).toMatchObject({
      status: "polled",
      nextCursor: JSON.parse("null"),
      hasMore: false,
    });
    expect(seenCalls).toEqual([
      { token: "ghp_poll_token_123", cursor: "<none>" },
      { token: "ghp_poll_token_123", cursor: "cursor-2" },
    ]);
  });

  test("rejects undeclared events, invalid payloads, secret leaks, and marks sign-in expired on SignInExpired", async () => {
    const tokenSecret = "ghp_poll_secret_xyz";
    let mode: "undeclared" | "badPayload" | "leakPayload" | "leakCursor" | "leakError" | "leakThrow" | "expired" = "undeclared";
    // Whatever the component or Effect writes to the console while polling, with every failure below.
    const consoleSpies = (["log", "info", "warn", "error", "debug"] as const).map((method) => spyOn(console, method));

    const connector = makeEventConnector({
      pollEvents: () => {
        if (mode === "undeclared") {
          return Effect.succeed({
            status: "polled",
            events: [
              {
                provider: "git-host",
                resourceType: "repository",
                instance: "acme/site",
                eventType: "unknown.event",
                eventId: "e1",
                occurredAt: 1000,
                payload: {},
              },
            ],
            maybeNextCursor: Option.none(),
          });
        }
        if (mode === "badPayload") {
          return Effect.succeed({
            status: "polled",
            events: [
              {
                provider: "git-host",
                resourceType: "repository",
                instance: "acme/site",
                eventType: "push",
                eventId: "e2",
                occurredAt: 1000,
                payload: { ref: "refs/heads/main" },
              },
            ],
            maybeNextCursor: Option.none(),
          });
        }
        if (mode === "leakPayload") {
          return Effect.succeed({
            status: "polled",
            events: [
              {
                provider: "git-host",
                resourceType: "repository",
                instance: "acme/site",
                eventType: "push",
                eventId: "e3",
                occurredAt: 1000,
                payload: { ref: "refs/heads/main", headSha: tokenSecret },
              },
            ],
            maybeNextCursor: Option.none(),
          });
        }
        if (mode === "leakCursor") {
          return Effect.succeed({
            status: "polled",
            events: [],
            maybeNextCursor: Option.some(`cursor-${tokenSecret}`),
          });
        }
        if (mode === "leakError") {
          return Effect.fail(failure(`poll failed with ${tokenSecret}`));
        }
        if (mode === "leakThrow") {
          throw new Error(`poll threw with ${tokenSecret}`);
        }
        return Effect.fail(signInExpired);
      },
    });

    const t = startBackend({
      "/convex/connection.ts": async () => connector.connection,
      "/convex/events.ts": async () => connector.events,
    });
    const connected = Schema.decodeUnknownSync(Schema.Struct({ status: Schema.Literal("connected"), connection: Schema.String }))(
      await t.action(action("connection:connect"), {
        organization: "org",
        reach: ["acme"],
        blob: tokenSecret,
        requested: [REPO_REF],
      }),
    );

    const poll = () => t.action(action("events:poll"), { connection: connected.connection, organization: ORGANIZATION, instances: [SITE] });

    mode = "undeclared";
    expect(await poll()).toEqual({ status: "refused", reason: 'undeclared event "unknown.event" on "git-host.repository"' });

    mode = "badPayload";
    expect(await poll()).toEqual({ status: "refused", reason: 'invalid payload for event "push" on "git-host.repository"' });

    for (const leakMode of ["leakPayload", "leakCursor", "leakError", "leakThrow"] as const) {
      mode = leakMode;
      const result = await poll();
      expect(result).toMatchObject({ status: "refused" });
      expect(JSON.stringify(result)).not.toContain(tokenSecret);
      // A failed poll answers no position, so the caller keeps the one it had.
      expect(result).not.toHaveProperty("nextCursor");
    }

    mode = "expired";
    expect(await poll()).toEqual({
      status: "refused",
      reason: "polling events failed: the account's sign-in is no longer accepted; sign in again",
    });
    const accounts = Schema.decodeUnknownSync(Schema.Array(Schema.Struct({ status: Schema.Struct({ _tag: Schema.String }) })))(
      await t.query(query("connection:forOrganization"), { organization: "org" }),
    );
    expect(Option.map(Arr.head(accounts), (account) => account.status._tag)).toEqual(Option.some("SignInExpired"));
    for (const spy of consoleSpies) {
      expect(Bun.inspect(spy.mock.calls)).not.toContain(tokenSecret);
      spy.mockRestore();
    }
  });

  test("refuses cleanly when pollEvents is omitted or returns a malformed cursor", async () => {
    const withoutPoll = makeEventConnector({});
    const t1 = startBackend({
      "/convex/connection.ts": async () => withoutPoll.connection,
      "/convex/events.ts": async () => withoutPoll.events,
    });
    const c1 = Schema.decodeUnknownSync(Schema.Struct({ status: Schema.Literal("connected"), connection: Schema.String }))(
      await t1.action(action("connection:connect"), {
        organization: "org",
        reach: ["acme"],
        blob: "token-1",
        requested: [REPO_REF],
      }),
    );
    expect(await t1.action(action("events:poll"), { connection: c1.connection, organization: ORGANIZATION, instances: [APP] })).toEqual({
      status: "refused",
      reason: "github does not support event polling",
    });

    const malformed = makeEventConnector({
      pollEvents: () => Effect.succeed(untyped({ status: "polled", events: [], maybeNextCursor: "not-an-option" })),
    });
    const t2 = startBackend({
      "/convex/connection.ts": async () => malformed.connection,
      "/convex/events.ts": async () => malformed.events,
    });
    const c2 = Schema.decodeUnknownSync(Schema.Struct({ status: Schema.Literal("connected"), connection: Schema.String }))(
      await t2.action(action("connection:connect"), {
        organization: "org",
        reach: ["acme"],
        blob: "token-2",
        requested: [REPO_REF],
      }),
    );
    expect(await t2.action(action("events:poll"), { connection: c2.connection, organization: ORGANIZATION, instances: [APP] })).toEqual({
      status: "refused",
      reason: "polling events gave an answer that can't be returned",
    });
  });
});

describe("events.poll instances", () => {
  const pushTo = (instance: string, eventId: string): ResourceEvent => ({
    provider: "git-host",
    resourceType: "repository",
    instance,
    eventType: "push",
    eventId,
    occurredAt: 1000,
    payload: { ref: "refs/heads/main", headSha: "abc123" },
  });

  /** A connector whose `pollEvents` records what it was given and answers `events` with the next cursor `cursor-2`. */
  const startPolling = async (events: ReadonlyArray<ResourceEvent>, options = { resolvesRepositories: false }) => {
    const seen: Array<{ readonly maybeInstances: Option.Option<ReadonlyArray<PolledResource>>; readonly maybeCursor: Option.Option<string> }> = [];
    const pollEvents: PollHandler["pollEvents"] = (input) => {
      seen.push({ maybeInstances: input.maybeInstances, maybeCursor: input.maybeCursor });
      return Effect.succeed({ status: "polled", events, maybeNextCursor: Option.some("cursor-2") });
    };
    const connector = makeEventConnector({ pollEvents }, options);
    const t = startBackend({
      "/convex/connection.ts": async () => connector.connection,
      "/convex/events.ts": async () => connector.events,
    });
    const { connection } = Schema.decodeUnknownSync(Schema.Struct({ status: Schema.Literal("connected"), connection: Schema.String }))(
      await t.action(action("connection:connect"), { organization: ORGANIZATION, reach: ["acme"], blob: "ghp_instances_token", requested: [REPO_REF] }),
    );
    const poll = (args: Readonly<Record<string, unknown>>) => t.action(action("events:poll"), { connection, organization: ORGANIZATION, ...args });
    return { t, seen, poll };
  };

  test.each([
    { name: "an empty list", instances: [], says: "events are polled for at least one resource, or instances is left out" },
    {
      name: "more than 100 instances",
      instances: Arr.makeBy(101, (index) => ({ ...APP, instance: `acme/app-${index}` })),
      says: "events are polled for at most 100 resources at once",
    },
    { name: "a resource type the connection doesn't enable", instances: [APP, { ...APP, resourceType: "tag" }], says: "Tags isn't enabled on this connection" },
    { name: "an opaque id", instances: [{ ...APP, instance: "R_kgDOapp" }], says: "that is no repository id" },
    { name: "an instance twice", instances: [APP, SITE, APP], says: 'the repository "acme/app" is polled more than once' },
    {
      name: "an instance twice, written another way",
      instances: [APP, { ...APP, instance: "Acme/App" }],
      says: 'the repository "acme/app" is polled more than once',
    },
    {
      name: "a resource type the connector doesn't have",
      instances: [{ provider: "git-host", resourceType: "issue", instance: "acme/1" }],
      says: 'github provides no resource type "issue" of "git-host"',
    },
    {
      name: "a provider the connector doesn't have",
      instances: [{ ...APP, provider: "docs" }],
      says: 'github provides no resource type "repository" of "docs"',
    },
    { name: "an instance that is no id", instances: [{ ...APP, instance: "acme" }], says: "that is no repository id" },
    { name: "every instance", instances: [{ ...APP, instance: "*" }], says: "events are polled for named resources, never every one" },
    { name: "a later instance outside the reach", instances: [APP, SITE, { ...APP, instance: "other/app" }], says: 'the connection doesn\'t reach "other"' },
  ])("refuses $name before the connector runs", async ({ instances, says }) => {
    const { seen, poll } = await startPolling([]);
    expect(await poll({ instances })).toEqual({ status: "refused", reason: says });
    expect(seen).toEqual([]);
  });

  test("only the organization that owns the connection can poll it, whatever it asks about", async () => {
    const { seen, poll } = await startPolling([pushTo("acme/app", "e1")]);
    expect(await poll({ organization: "other-org", instances: [APP] })).toEqual({ status: "refused", reason: "the connection doesn't exist" });
    expect(seen).toEqual([]);
  });

  test("gives the system each asked resource, parsed, and drops an event of one it wasn't asked about", async () => {
    const { seen, poll } = await startPolling([pushTo("Acme/App", "e1"), pushTo("acme/site", "e2"), pushTo("acme/docs", "e3"), pushTo("other/app", "e4")]);
    const answer = await poll({ instances: [APP, SITE] });
    expect(answer).toEqual({
      status: "polled",
      events: [pushTo("acme/app", "e1"), pushTo("acme/site", "e2")],
      nextCursor: "cursor-2",
      hasMore: false,
    });
    expect(seen.map(({ maybeInstances }) => maybeInstances)).toEqual([
      Option.some([
        { provider: "git-host", resourceType: "repository", id: "acme/app", parts: { organization: "acme", name: "app" } },
        { provider: "git-host", resourceType: "repository", id: "acme/site", parts: { organization: "acme", name: "site" } },
      ]),
    ]);
  });

  test("the caller alone keeps the position: the component stores none and asks from the cursor it is given", async () => {
    const { t, seen, poll } = await startPolling([pushTo("acme/app", "e1")]);
    expect(await poll({ instances: [APP] })).toMatchObject({ status: "polled", nextCursor: "cursor-2" });
    expect(await poll({ instances: [APP] })).toMatchObject({ status: "polled", nextCursor: "cursor-2" });
    expect(await poll({ instances: [APP], cursor: "cursor-2" })).toMatchObject({ status: "polled" });
    expect(seen.map(({ maybeCursor }) => maybeCursor)).toEqual([Option.none(), Option.none(), Option.some("cursor-2")]);
    for (const table of Record.keys(connectionTables)) {
      const rows = await t.run((ctx) => ctx.db.query(table).take(256));
      expect(JSON.stringify(rows)).not.toContain("cursor-2");
    }
  });

  test("without instances, polls as before: the system is asked about no resources and every event goes back", async () => {
    const events = [pushTo("acme/app", "e1"), pushTo("acme/docs", "e2")];
    const { seen, poll } = await startPolling(events);
    expect(await poll({})).toEqual({ status: "polled", events, nextCursor: "cursor-2", hasMore: false });
    expect(seen.map(({ maybeInstances }) => maybeInstances)).toEqual([Option.none()]);
  });

  test("refuses an opaque immutable id even for a type that implements resolve, and the caller keeps its position", async () => {
    const { seen, poll } = await startPolling([pushTo("acme/app", "e1")], { resolvesRepositories: true });
    // Events carry ids as the type writes them, so a poll for an opaque id would drop every event and move the position past them.
    expect(await poll({ instances: [{ ...APP, instance: "R_kgDOapp" }], cursor: "cursor-1" })).toEqual({
      status: "refused",
      reason: "that is no repository id",
    });
    expect(seen).toEqual([]);
  });
});
