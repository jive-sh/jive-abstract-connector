import { Effect, Option } from "effect";
import type { ConnectorSystem } from "../../src/index";
import { codedFailure, failure, type sampleHost, sampleSystem } from "../../src/testing/sample/system";

const { repository } = sampleSystem.resources;

/**
 * The sample system, answering each kind of reply a system can give. What it answers is chosen by the name a call is on, so
 * the same calls get the same answers whatever form the contract between the connector and its system has.
 */
export const wireSystem: ConnectorSystem<readonly [typeof sampleHost], string> = {
  ...sampleSystem,
  refresh: (input) => (input.blob.includes("stuck") ? Effect.fail(codedFailure("stuck", "refused")) : sampleSystem.refresh(input)),
  issue: (input) =>
    input.grant.permission === "administer"
      ? Effect.succeed({ status: "issued", variables: { SAMPLE_LINK: "lasting" }, maybeExpiresAt: Option.none() })
      : sampleSystem.issue(input),
  resources: {
    ...sampleSystem.resources,
    repository: {
      ...repository,
      create: (input) => {
        const { name } = input.spec;
        const approval = { status: "passkeyApproval", reason: "a passkey approves it", url: "https://example.test/approve", rpId: "example.test" } as const;
        if (name === "slow") return Effect.succeed({ status: "inProgress", retryAfterSeconds: 5 });
        if (name === "person") return Effect.succeed({ status: "personNeeded", reason: "a person creates it", url: "https://example.test/new" });
        if (name === "unregistered") return Effect.succeed({ ...approval, maybePasskeyId: Option.none() });
        if (name === "registered") return Effect.succeed({ ...approval, maybePasskeyId: Option.some("passkey-1") });
        if (name === "denied") return Effect.succeed({ status: "refused", reason: "the account may not" });
        if (name === "failing") return Effect.fail(failure("the system is down"));
        return repository.create(input);
      },
      update: (input) => (input.id === "acme/missing" ? Effect.succeed({ status: "missing" }) : repository.update(input)),
      remove: (input) => {
        if (input.id === "acme/missing") return Effect.succeed({ status: "missing" });
        if (input.id === "acme/person") return Effect.succeed({ status: "personNeeded", reason: "a person deletes it", url: "https://example.test/delete" });
        return repository.remove(input);
      },
    },
  },
};
