import { Formatter, Option, String as Str } from "effect";
import type { ResourceAbstract, ScaffoldFiles, ScaffoldInput } from "./abstract";
import { BUN_TYPES_VERSION_RANGE, CONVEX_VERSION_RANGE, EXAMPLE_APP_DIR, TYPESCRIPT_VERSION_RANGE } from "../common/constants";

/**
 * The files `<cli> create` writes. Each is a plain function of the scaffold input, so an abstract extending this
 * one composes them rather than restating them. Templates are strings in code, not files on disk: the CLI ships
 * as a compiled binary, which has no package directory to read templates from.
 */

function json(value: unknown): string {
  return `${Formatter.formatJson(value, { space: 2 })}\n`;
}

function lines(...text: ReadonlyArray<string>): string {
  return `${text.join("\n")}\n`;
}

const HOOKS = {
  "jive:cicd:build:plan": "build-plan",
  "jive:cicd:build": "build",
  "jive:cicd:audit": "audit",
  "jive:cicd:deploy:plan": "deploy-plan",
  "jive:cicd:upload-artifacts": "upload-artifacts",
  "jive:cicd:deploy": "deploy",
} as const;

function packageJson(abstract: ResourceAbstract, input: ScaffoldInput): string {
  const { cliName } = abstract;
  return json({
    $schema: "./package.schema.json",
    name: input.packageName,
    version: "0.1.0",
    license: "MIT",
    type: "module",
    scripts: {
      ...Object.fromEntries(Object.entries(HOOKS).map(([script, hook]) => [script, `${cliName} cicd ${hook}`])),
      codegen: `${cliName} codegen`,
      dev: `${cliName} dev`,
    },
    peerDependencies: { convex: CONVEX_VERSION_RANGE, ...(abstract.dependency === "runtime" ? { effect: "^4.1.7" } : {}) },
    devDependencies: {
      "@types/bun": BUN_TYPES_VERSION_RANGE,
      ...(abstract.dependency === "runtime" ? { convex: "1.51.0", effect: "4.1.7" } : { convex: CONVEX_VERSION_RANGE }),
      typescript: TYPESCRIPT_VERSION_RANGE,
    },
    jive: {},
  });
}

/** The settings every connector is audited with; the build emits with its own. */
const TSCONFIG = lines('{ "extends": "jive-abstract-connector/tsconfig.package.json" }');

/** The settings `convex init` writes for an app's functions, so the example app typechecks the way Convex does. */
const EXAMPLE_APP_TSCONFIG = json({
  compilerOptions: {
    allowJs: true,
    strict: true,
    moduleResolution: "Bundler",
    jsx: "react-jsx",
    skipLibCheck: true,
    allowSyntheticDefaultImports: true,
    target: "ESNext",
    lib: ["ES2023", "dom"],
    forceConsistentCasingInFileNames: true,
    module: "ESNext",
    isolatedModules: true,
    noEmit: true,
  },
  include: ["./**/*"],
  exclude: ["./_generated"],
});

const RENOVATE_JSON = json({
  $schema: "https://docs.renovatebot.com/renovate-schema.json",
  extends: ["github>jive-sh/.github"],
});

const GITIGNORE = lines(
  "node_modules",
  "dist",
  ".DS_Store",
  "package.schema.json",
  "# The local Convex deployment `codegen` and `audit` run against",
  ".convex",
  ".env.local",
  `${EXAMPLE_APP_DIR}/_generated`,
);

const PIPELINE_YML = lines(
  "name: CI/CD Pipeline",
  "",
  "concurrency:",
  "  group: ${{ github.workflow }}-${{ github.ref }}",
  "  cancel-in-progress: true",
  "",
  "on:",
  "  pull_request:",
  "  push:",
  "  workflow_dispatch:",
  "",
  "# A reusable workflow can only reduce the caller's permissions; the deploy job needs id-token:write for npm",
  "# trusted publishing, so the caller grants it here.",
  "permissions:",
  "  contents: read",
  "  id-token: write",
  "",
  "jobs:",
  "  pipeline:",
  "    name: Pipeline",
  "    uses: jive-sh/jive/.github/workflows/reusable-pipeline.yml@main",
  "    secrets: inherit",
);

function readme(abstract: ResourceAbstract, input: ScaffoldInput): string {
  return lines(
    `# ${input.packageName}`,
    "",
    `A Jive resource: a Convex component, \`${input.componentName}\`, published to npm. It extends`,
    `\`${abstract.abstractPackageName}\`, whose \`${abstract.cliName}\` CLI builds, audits and publishes it.`,
    "",
    "## Install it in a Convex app",
    "",
    "```ts",
    "// convex/convex.config.ts",
    `import ${input.componentName} from "${input.packageName}/convex.config.js";`,
    "",
    "const app = defineApp();",
    `app.use(${input.componentName}); // pass { env: { ... } } if the component declares environment variables`,
    "export default app;",
    "```",
    "",
    `The app then calls its functions through \`components.${input.componentName}\`. \`${EXAMPLE_APP_DIR}\` is a working example.`,
    ...(abstract.dependency === "runtime"
      ? [
          "",
          "The app supplies Convex and Effect. Keep their ranges in `peerDependencies` and pin the versions used for",
          "tests in `devDependencies`.",
        ]
      : []),
    "",
    "## Work on it",
    "",
    "- `src/component/` is the component. After changing its functions, run `bun run codegen`, which regenerates",
    "  `src/component/_generated` against a local Convex backend (no Convex account needed). Commit the result.",
    `- \`src/client/index.ts\` is the package's main entry. It exports the connector's identity, \`${input.componentName}Identity\`.`,
    "  The build records that export's name, the component's name and its environment variables in the published",
    "  package.json's `jive.connector`, which an organization reads to install the connector.",
    "- `bun run jive:cicd:build` validates `package.json`, emits the package into `dist/package`, and writes",
    "  `package.schema.json` (matching `bun run dev`). `bun run jive:cicd:audit` validates `package.json` and",
    "  `package.schema.json`, type-checks the package, runs its tests, lints it, checks its formatting and checks that the",
    `  committed generated code is current, then pushes \`${EXAMPLE_APP_DIR}\`, with the built package installed, to a local backend.`,
    "- The lint bans `null` and `undefined`: a value that may be absent is Effect's `Option`.",
    "- A push to `main` publishes the version in package.json to npm, so bump it with every change meant for `main`.",
  );
}

/** `src/component/convex.config.ts`. `env` maps each declared variable to its validator, e.g. `{ API_TOKEN: "v.string()" }`. */
export function componentConfigSource(input: ScaffoldInput & { readonly env: Readonly<Record<string, string>> }): string {
  const variables = Object.entries(input.env);
  if (variables.length === 0) {
    return lines(
      `import { defineComponent } from "convex/server";`,
      "",
      "// Declare the environment variables this resource reads, e.g. defineComponent(name, { env: { API_TOKEN: v.string() } }).",
      "// The installing app supplies their values in app.use(component, { env }).",
      `export default defineComponent(${JSON.stringify(input.componentName)});`,
    );
  }
  return lines(
    `import { defineComponent } from "convex/server";`,
    `import { v } from "convex/values";`,
    "",
    `export default defineComponent(${JSON.stringify(input.componentName)}, {`,
    "  env: {",
    ...variables.map(([name, validator]) => `    ${name}: ${validator},`),
    "  },",
    "});",
  );
}

/**
 * `example/convex/convex.config.ts`: the app installing the component. `env` maps each declared variable to the
 * TypeScript expression supplying it, e.g. `{ API_TOKEN: "app.env.API_TOKEN" }` or a string literal.
 */
export function exampleAppConfigSource(input: ScaffoldInput & { readonly env: Readonly<Record<string, string>> }): string {
  const variables = Object.entries(input.env);
  const options = variables.length === 0 ? "" : `, {\n  env: {\n${variables.map(([name, value]) => `    ${name}: ${value},`).join("\n")}\n  },\n}`;
  return lines(
    `import { defineApp } from "convex/server";`,
    `import ${input.componentName} from ${JSON.stringify(`${input.packageName}/convex.config.js`)};`,
    "",
    "const app = defineApp();",
    `app.use(${input.componentName}${options});`,
    "",
    "export default app;",
  );
}

/** Every file a resource package has, whatever its kind. */
export function commonScaffoldFiles(abstract: ResourceAbstract, input: ScaffoldInput): ScaffoldFiles {
  return {
    "package.json": packageJson(abstract, input),
    "tsconfig.json": TSCONFIG,
    "convex.json": json({ functions: EXAMPLE_APP_DIR }),
    ".gitignore": GITIGNORE,
    "renovate.json": RENOVATE_JSON,
    ".github/workflows/pipeline.yml": PIPELINE_YML,
    "README.md": readme(abstract, input),
    "src/component/convex.config.ts": componentConfigSource({ ...input, env: {} }),
    "src/component/schema.ts": lines(
      `import { defineSchema } from "convex/server";`,
      "",
      "// The component's own tables; an installing app cannot read them except through the component's functions.",
      "export default defineSchema({});",
    ),
    [`${EXAMPLE_APP_DIR}/convex.config.ts`]: exampleAppConfigSource({ ...input, env: {} }),
    [`${EXAMPLE_APP_DIR}/tsconfig.json`]: EXAMPLE_APP_TSCONFIG,
  };
}

/** A plain resource's starting functions: one query, and an example-app action calling it. */
export function resourceScaffold(input: ScaffoldInput): ScaffoldFiles {
  return {
    "src/component/lib.ts": lines(
      `import { v } from "convex/values";`,
      `import { query } from "./_generated/server";`,
      "",
      "/** Answers without doing any work, so an installing app can check the component is installed. */",
      "export const ping = query({",
      "  args: {},",
      `  returns: v.literal("pong"),`,
      `  handler: async () => "pong" as const,`,
      "});",
    ),
    [`${EXAMPLE_APP_DIR}/example.ts`]: lines(
      `import { v } from "convex/values";`,
      `import { components } from "./_generated/api";`,
      `import { query } from "./_generated/server";`,
      "",
      "export const ping = query({",
      "  args: {},",
      `  returns: v.literal("pong"),`,
      `  handler: (ctx) => ctx.runQuery(components.${input.componentName}.lib.ping, {}),`,
      "});",
    ),
  };
}

const IDENTIFIER = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

/**
 * The component name a package gets unless one is given: its name without a scope or the `jive-connector-`
 * prefix, in camelCase, e.g. `jive-connector-npm` → `npm` and `jive-connector-my-service` → `myService`. None when that is
 * not a JavaScript identifier, since an app reaches the component as `components.<name>`.
 */
export function componentNameFor(packageName: string): Option.Option<string> {
  const words = packageName
    .replace(/^@[^/]+\//, "")
    .replace(/^jive-connector-/, "")
    .split(/[-_.]+/)
    .filter((word) => word.length > 0);
  const name = words.map((word, index) => (index === 0 ? word : Str.capitalize(word))).join("");
  return IDENTIFIER.test(name) ? Option.some(name) : Option.none();
}

export function isComponentName(name: string): boolean {
  return IDENTIFIER.test(name);
}
