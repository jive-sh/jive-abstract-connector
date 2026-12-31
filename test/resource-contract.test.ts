import { afterAll, describe, expect, expectTypeOf, setDefaultTimeout, test } from "bun:test";
import type { VNull, VObject, VString } from "convex/values";
import { Option } from "effect";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { OperationArgs } from "../src/index";
import { contractCheckSource } from "../tools/resource-cli/modules/contract/check-source";

/**
 * Compiles the generated check against hand-written `ComponentApi` types, so what the check accepts is pinned
 * by tsc itself rather than by reading the type.
 */

// Each test compiles a program, which takes a busy machine far longer than the usual five seconds.
setDefaultTimeout(240_000);

const dir = mkdtempSync(join(tmpdir(), "jive-connector-contract-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
mkdirSync(join(dir, "node_modules/contract-abstract"), { recursive: true });
symlinkSync(resolve(import.meta.dir, "../node_modules/typescript"), join(dir, "node_modules/typescript"));

const REF = (kind: string, args: string, returns: string) =>
  `{ _type: ${JSON.stringify(kind)}; _visibility: "internal"; _args: ${args}; _returnType: ${returns}; _componentPath: Name }`;

writeFileSync(join(dir, "node_modules/contract-abstract/package.json"), JSON.stringify({ name: "contract-abstract", types: "index.d.ts" }));
writeFileSync(
  join(dir, "node_modules/contract-abstract/index.d.ts"),
  `export type Contract<Name extends string | undefined = string | undefined> = { registry: { exists: ${REF("action", "{ name: string }", "boolean")} } };\n`,
);

function check(componentApi: string): { exitCode: number; output: string } {
  writeFileSync(join(dir, "component.ts"), `export type ComponentApi<Name extends string | undefined = string | undefined> = ${componentApi};\n`);
  writeFileSync(
    join(dir, "check.ts"),
    contractCheckSource({
      componentApiType: "Contract",
      abstractPackageName: "contract-abstract",
      componentApiImport: "./component.js",
      maybeConnectorImport: Option.none(),
    }),
  );
  const result = Bun.spawnSync(
    [resolve(dir, "node_modules/typescript/bin/tsc"), "--noEmit", "--strict", "--moduleResolution", "bundler", "--module", "esnext", "check.ts"],
    { cwd: dir, stdout: "pipe", stderr: "pipe" },
  );
  return { exitCode: result.exitCode, output: result.stdout.toString() };
}

describe("the contract check", () => {
  test("preserves optional operation arguments in the provider contract", () => {
    type Pin = VObject<{ id: string }, Record<string, VString>, "optional">;
    type Args = OperationArgs<{ args: { revision: VString; pin: Pin }; returns: VNull; requires: "read"; authorizeOn: "resource"; idArguments: [] }>;
    // Each way a caller may leave the pin out or give it, and none in which it may leave the revision out.
    expectTypeOf<{ revision: string }>().toExtend<Args>();
    expectTypeOf<{ revision: string; pin: { id: string } }>().toExtend<Args>();
    expectTypeOf<{ pin: { id: string } }>().not.toExtend<Args>();
    expectTypeOf<{ revision: string; pin: string }>().not.toExtend<Args>();
    expectTypeOf<keyof Args>().toEqualTypeOf<"revision" | "pin">();
  });

  test("accepts exactly the contract's function, alongside others", () => {
    expect(check(`{ registry: { exists: ${REF("action", "{ name: string }", "boolean")}; extra: ${REF("query", "{}", "null")} } }`).exitCode).toBe(0);
  });

  test("names a missing module or function", () => {
    expect(check(`{ other: {} }`).output).toContain(`"the module registry is missing"`);
    expect(check(`{ registry: {} }`).output).toContain(`"registry.exists is missing"`);
    // Two TypeScript runs, which a busy machine takes seconds over.
  });

  test("refuses a different kind, an extra required argument, or a different return type", () => {
    for (const ref of [
      REF("query", "{ name: string }", "boolean"),
      REF("action", "{ name: string; scope: string }", "boolean"),
      REF("action", "{ name: string }", "string"),
    ]) {
      expect(check(`{ registry: { exists: ${ref} } }`).output).toContain(`"registry.exists does not have the contract's kind, arguments or return type"`);
    }
    // Three TypeScript runs, as tools/provider-abstract.test.ts allows for its own.
  });

  test("permits an optional contract function when omitted and verifies its signature when present", () => {
    const exists = REF("action", "{ name: string }", "boolean");
    const optionalQuery = REF("query", "{}", "Array<string>");
    const wrongKind = REF("mutation", "{}", "Array<string>");
    writeFileSync(
      join(dir, "node_modules/contract-abstract/index.d.ts"),
      `export type Contract<Name extends string | undefined = string | undefined> = { registry: { exists: ${exists}; optionalQuery?: ${optionalQuery} } };\n`,
    );
    try {
      expect(check(`{ registry: { exists: ${exists} } }`).exitCode).toBe(0);
      expect(check(`{ registry: { exists: ${exists}; optionalQuery: ${optionalQuery} } }`).exitCode).toBe(0);
      expect(check(`{ registry: { exists: ${exists}; optionalQuery: ${wrongKind} } }`).output).toContain(
        `"registry.optionalQuery does not have the contract's kind, arguments or return type"`,
      );
    } finally {
      writeFileSync(
        join(dir, "node_modules/contract-abstract/index.d.ts"),
        `export type Contract<Name extends string | undefined = string | undefined> = { registry: { exists: ${exists} } };\n`,
      );
    }
  });
});
