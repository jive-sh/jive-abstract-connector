import { Option, Record, Schema } from "effect";

export type Versions = Readonly<Record<string, string>>;

/** Package scripts, imports and tests must never inherit pipeline tokens or opt into live tests. */
export function fixtureEnvironment(parent: Readonly<Record<string, string>>, home: string) {
  return {
    extendEnv: false,
    env: { PATH: Option.getOrElse(Record.get(parent, "PATH"), () => "/usr/bin:/bin"), HOME: home, CI: "true", TZ: "UTC" },
  };
}

export const HOST: Versions = { effect: "4.1.7", convex: "1.51.0" };
export const WORKFLOW = "@jive-sh/workflow-platform";
const PEERS = [...Object.keys(HOST), WORKFLOW];
const version = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const ranges = Schema.Record(Schema.String, Schema.String);

export const Installed = Schema.Struct({
  name: Schema.String,
  version: Schema.String,
  peerDependencies: Schema.OptionFromOptionalKey(ranges),
  dependencies: Schema.OptionFromOptionalKey(ranges),
});

export function peerPlan(peers: Versions, dependencies: Versions) {
  const minimum: Record<string, string> = {};
  const newest: Record<string, string> = {};
  const errors: Array<string> = [];
  for (const name of PEERS) {
    if (Record.has(dependencies, name)) errors.push(`Move ${name} from dependencies to peerDependencies`);
    const maybeRange = Record.get(peers, name);
    if (Option.isNone(maybeRange)) {
      if (name !== WORKFLOW) errors.push(`Missing peer ${name}`);
      continue;
    }
    const range = maybeRange.value;
    const floor = range.slice(1);
    if (!range.startsWith("^") || !version.test(floor) || !Bun.semver.satisfies(floor, range)) {
      errors.push(`${name} needs a caret range with a complete stable minimum, got ${range}`);
      continue;
    }
    const maybeHost = Record.get(HOST, name);
    if (Option.isSome(maybeHost) && !Bun.semver.satisfies(maybeHost.value, range)) {
      errors.push(`${name} ${range} excludes the organization version ${maybeHost.value}`);
    }
    minimum[name] = floor;
    newest[name] = range;
  }
  return { errors, minimum, newest, host: { ...minimum, ...HOST } };
}

/** Reproduce the host's direct adapter pin without overriding any transitive dependency range. */
export function fixtureAdapters(selected: Versions): Versions {
  return Option.contains(Record.get(selected, "effect"), "4.1.7") ? { "@effect/platform-bun": "4.1.7" } : {};
}

/** Check the installed graph, including the peer constraints Bun may only warn about. */
export function peerFailures(input: {
  readonly installed: typeof Installed.Type;
  readonly location: string;
  readonly atRoot: boolean;
  readonly selected: Versions;
}): ReadonlyArray<string> {
  const { installed, location, atRoot, selected } = input;
  const failures: Array<string> = [];
  for (const [name, actual] of Object.entries(selected)) {
    if (installed.name === name && (!atRoot || installed.version !== actual)) {
      failures.push(`${location} brings ${name}@${installed.version}, expected only root ${name}@${actual}`);
    }
    for (const maybeDependencies of [installed.peerDependencies, installed.dependencies]) {
      const maybeRange = Option.flatMap(maybeDependencies, Record.get(name));
      if (Option.isSome(maybeRange) && !Bun.semver.satisfies(actual, maybeRange.value)) {
        failures.push(`${location} needs ${name} ${maybeRange.value}, installed ${actual}`);
      }
    }
  }
  return failures;
}
