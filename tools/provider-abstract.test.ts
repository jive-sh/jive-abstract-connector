import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import ts from "typescript";
import { defineProvider } from "../src/index";
import { providerAbstract } from "./provider-abstract";

test("a generated connection emits declarations against the published connector", () => {
  const scratch = resolve(".scratch");
  mkdirSync(scratch, { recursive: true });
  const root = mkdtempSync(join(scratch, "provider-declarations-"));
  const files = providerAbstract({
    packageName: "jive-abstract-connector-sample-host",
    provider: defineProvider({ kind: "sample-host", resourceTypes: {} }),
    exportName: "sampleHost",
    componentApiType: "SampleHostComponentApi",
  }).scaffold({ packageName: "sample", componentName: "sample" });
  for (const [name, text] of Object.entries(files)) {
    const path = join(root, name);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
  }
  writeFileSync(join(root, "provider.ts"), [
    'import { defineProvider } from "jive-abstract-connector";',
    'export const sampleHost = defineProvider({ kind: "sample-host", resourceTypes: {} });',
  ].join("\n"));
  writeFileSync(join(root, "src/component/system.ts"), [
    'import type { ConnectorSystem } from "jive-abstract-connector";',
    'import type { sampleHost } from "jive-abstract-connector-sample-host";',
    'export declare const system: ConnectorSystem<readonly [typeof sampleHost], string>;',
  ].join("\n"));
  const program = ts.createProgram([join(root, "src/component/connection.ts")], {
    target: ts.ScriptTarget.ESNext,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    strict: true,
    skipLibCheck: true,
    declaration: true,
    emitDeclarationOnly: true,
    outDir: join(root, "declarations"),
    paths: {
      "jive-abstract-connector": [resolve("node_modules/jive-abstract-connector-published/src/index.ts")],
      "jive-abstract-connector-sample-host": [join(root, "provider.ts")],
    },
  });
  const emitted = program.emit();
  const errors = [...ts.getPreEmitDiagnostics(program), ...emitted.diagnostics]
    .filter(({ category }) => category === ts.DiagnosticCategory.Error)
    .map(({ code, messageText }) => ({ code, message: ts.flattenDiagnosticMessageText(messageText, "\n") }));
  expect(errors).toEqual([]);
}, 30_000);
