import { Array as Arr, Option, Record, Result, Schema } from "effect";

/**
 * The events a connector delivers only when it is asked (`events.poll`), declared on its `ConnectorIdentity` and
 * written into `jive.connector.polledEvents` at build time. A service that sends no webhook for an event (GitHub for a
 * reaction, Google Docs for a comment) has its events here, so an organization knows which of the events its workflows
 * listen to it must ask for, and never asks for one that arrives by webhook.
 *
 * Plain data, as `webhookIngress` is, so an organization's `convex.config.ts` bundling a connector's identity stays light.
 */

const NonEmptyText = Schema.String.check(Schema.makeFilter((value) => value.trim().length > 0));

export const PolledEventSchema = Schema.Struct({
  /** The provider's `kind`, such as `git-host`. */
  provider: NonEmptyText,
  /** A resource type of that provider, such as `pullRequest`. */
  resourceType: NonEmptyText,
  /** An event that resource type declares, such as `comment.reacted`. */
  eventType: NonEmptyText,
});
export type PolledEvent = typeof PolledEventSchema.Type;

/** How an entry is named in a message: `git-host.pullRequest comment.reacted`. */
export const polledEventName = (entry: PolledEvent): string => `${entry.provider}.${entry.resourceType} ${entry.eventType}`;

const keyOf = (entry: PolledEvent): string => `${entry.provider}\0${entry.resourceType}\0${entry.eventType}`;

export const PolledEventsSchema = Schema.Array(PolledEventSchema).check(
  Schema.makeFilter((entries) => {
    const seen = new Set<string>();
    for (const entry of entries) {
      if (seen.has(keyOf(entry))) return `polledEvents lists ${polledEventName(entry)} twice`;
      seen.add(keyOf(entry));
    }
    return true;
  }),
);
export type PolledEvents = typeof PolledEventsSchema.Type;

/** Reusable optional `polledEvents` struct field shared by `ConnectorIdentity` and `ConnectorManifestSchema`. */
export const OptionalPolledEventsField = Schema.Struct({
  polledEvents: Schema.optionalKey(PolledEventsSchema),
});

/** Decodes an unknown value into validated {@link PolledEvents}, or says why it isn't: a malformed or repeated entry. */
export const validatePolledEvents = (value: unknown): Result.Result<PolledEvents, string> =>
  Result.mapError(Schema.decodeUnknownResult(PolledEventsSchema)(value), (error) => error.message);

/**
 * What of a connector `polledEvents` is checked against: each provider's kind and the events each of its resource types
 * declares, and whether its system implements `pollEvents`. A built connector (`defineConnector`) is one.
 */
export const PollingConnectorSchema = Schema.Struct({
  providers: Schema.Array(
    Schema.Struct({
      kind: Schema.String,
      resourceTypes: Schema.Record(Schema.String, Schema.Struct({ events: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)) })),
    }),
  ),
  pollsEvents: Schema.Boolean,
});
export type PollingConnector = typeof PollingConnectorSchema.Type;

/**
 * Whether `polledEvents` fits the connector that declares them: each entry names a provider the connector implements,
 * a resource type of that provider and an event that type declares, and a non-empty list comes with a system that
 * implements `pollEvents`. Fails naming the first entry that doesn't fit.
 */
export const checkPolledEventsAgainstConnector = (input: PollingConnector & { readonly polledEvents: PolledEvents }): Result.Result<void, string> => {
  for (const entry of input.polledEvents) {
    const maybeProvider = Option.fromUndefinedOr(input.providers.find((provider) => provider.kind === entry.provider));
    if (Option.isNone(maybeProvider)) return Result.fail(`polledEvents names ${polledEventName(entry)}, but the connector has no provider "${entry.provider}"`);
    const maybeType = Record.get(maybeProvider.value.resourceTypes, entry.resourceType);
    if (Option.isNone(maybeType)) {
      return Result.fail(`polledEvents names ${polledEventName(entry)}, but "${entry.provider}" has no resource type "${entry.resourceType}"`);
    }
    const maybeEvent = Option.flatMap(Option.fromUndefinedOr(maybeType.value.events), Record.get(entry.eventType));
    if (Option.isNone(maybeEvent)) {
      return Result.fail(`polledEvents names ${polledEventName(entry)}, but "${entry.provider}.${entry.resourceType}" declares no event "${entry.eventType}"`);
    }
  }
  const maybeFirst = Arr.head(input.polledEvents);
  if (Option.isSome(maybeFirst) && !input.pollsEvents) {
    return Result.fail(`polledEvents lists ${polledEventName(maybeFirst.value)}, but the connector's system has no pollEvents to ask for it`);
  }
  return Result.void;
};
