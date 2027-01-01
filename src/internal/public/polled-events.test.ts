import { describe, expect, test } from "bun:test";
import { Result } from "effect";
import { checkPolledEventsAgainstConnector, validatePolledEvents, type PollingConnector } from "./polled-events";

const reacted = { provider: "git-host", resourceType: "pullRequest", eventType: "comment.reacted" };
const connector: PollingConnector = {
  providers: [{ kind: "git-host", resourceTypes: { pullRequest: { events: { "comment.reacted": {}, "comment.created": {} } }, repository: {} } }],
  pollsEvents: true,
};

describe("validatePolledEvents", () => {
  test("takes a list of distinct entries, the empty one included", () => {
    expect(validatePolledEvents([reacted, { ...reacted, eventType: "comment.created" }])).toEqual(
      Result.succeed([reacted, { ...reacted, eventType: "comment.created" }]),
    );
    expect(validatePolledEvents([])).toEqual(Result.succeed([]));
  });

  test("refuses an entry listed twice, naming it", () => {
    const validated = validatePolledEvents([reacted, reacted]);
    expect(Result.isFailure(validated) && validated.failure).toContain("polledEvents lists git-host.pullRequest comment.reacted twice");
  });

  test.each([
    { name: "not a list", value: reacted },
    { name: "an empty provider", value: [{ ...reacted, provider: " " }] },
    { name: "no eventType", value: [{ provider: "git-host", resourceType: "pullRequest" }] },
  ])("refuses $name", ({ value }) => {
    expect(Result.isFailure(validatePolledEvents(value))).toBe(true);
  });
});

describe("checkPolledEventsAgainstConnector", () => {
  test("accepts entries the connector's providers declare", () => {
    expect(checkPolledEventsAgainstConnector({ ...connector, polledEvents: [reacted] })).toEqual(Result.void);
  });

  test.each([
    {
      name: "a provider the connector doesn't have",
      entry: { ...reacted, provider: "issue-tracker" },
      says: 'polledEvents names issue-tracker.pullRequest comment.reacted, but the connector has no provider "issue-tracker"',
    },
    {
      name: "a resource type the provider doesn't have",
      entry: { ...reacted, resourceType: "issue" },
      says: 'polledEvents names git-host.issue comment.reacted, but "git-host" has no resource type "issue"',
    },
    {
      name: "an event the resource type doesn't declare",
      entry: { ...reacted, eventType: "merged" },
      says: 'polledEvents names git-host.pullRequest merged, but "git-host.pullRequest" declares no event "merged"',
    },
    {
      name: "an event of a resource type that declares none",
      entry: { ...reacted, resourceType: "repository" },
      says: 'polledEvents names git-host.repository comment.reacted, but "git-host.repository" declares no event "comment.reacted"',
    },
  ])("refuses $name, naming the entry", ({ entry, says }) => {
    expect(checkPolledEventsAgainstConnector({ ...connector, polledEvents: [entry] })).toEqual(Result.fail(says));
  });

  test("refuses a non-empty list from a connector whose system has no pollEvents, and takes an empty one", () => {
    expect(checkPolledEventsAgainstConnector({ ...connector, pollsEvents: false, polledEvents: [reacted] })).toEqual(
      Result.fail("polledEvents lists git-host.pullRequest comment.reacted, but the connector's system has no pollEvents to ask for it"),
    );
    expect(checkPolledEventsAgainstConnector({ ...connector, pollsEvents: false, polledEvents: [] })).toEqual(Result.void);
  });
});
