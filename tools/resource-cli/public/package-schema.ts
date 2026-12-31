import { Effect, FileSystem, Formatter, JsonSchema, Option, Predicate, Schema, Struct, pipe } from "effect";
import { GENERATED_PACKAGE_JSON_FIELDS } from "jive-abstract-library";
import { resolve } from "node:path";

export const PACKAGE_JSON_FILE = "package.json";
export const PACKAGE_SCHEMA_FILE = "package.schema.json";
export const PACKAGE_SCHEMA_REF = `./${PACKAGE_SCHEMA_FILE}`;

function withMetaSchema(schema: JsonSchema.JsonSchema): JsonSchema.JsonSchema {
  return { $schema: JsonSchema.META_SCHEMA_URI_DRAFT_07, ...schema };
}

/** A real package.json carries many fields an abstract does not model; they must not be errors. */
function allowAdditionalProperties(schema: JsonSchema.JsonSchema): JsonSchema.JsonSchema {
  return { ...schema, additionalProperties: true };
}

/**
 * Effect renders a `never`-typed field as `{}`, which accepts anything — correct for its own
 * decoder, useless in an editor. Draft-07's boolean `false` schema is what actually rejects the key.
 */
function banGeneratedFields(schema: JsonSchema.JsonSchema): JsonSchema.JsonSchema {
  if (!Predicate.isObject(schema["properties"])) return schema;
  return { ...schema, properties: { ...schema["properties"], ...Struct.Record(GENERATED_PACKAGE_JSON_FIELDS, false) } };
}

/**
 * Effect emits a single-element `items` tuple plus a matching `additionalItems` for homogeneous
 * arrays; draft-07 consumers expect the simpler single-schema `items` form.
 */
function normalizeArrays(schema: JsonSchema.JsonSchema): JsonSchema.JsonSchema {
  const normalized: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(schema)) {
    normalized[key] = normalizeNode(child);
  }

  const items = normalized["items"];
  const additionalItems = normalized["additionalItems"];
  if (
    normalized["type"] === "array" &&
    Array.isArray(items) &&
    items.length === 1 &&
    "additionalItems" in normalized &&
    JSON.stringify(items[0]) === JSON.stringify(additionalItems)
  ) {
    normalized["items"] = items[0];
    Reflect.deleteProperty(normalized, "additionalItems");
  }

  return normalized;
}

function normalizeNode(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(normalizeNode);
  return Predicate.isObject(value) ? normalizeArrays(value) : value;
}

/** Renders a manifest schema as a draft-07 JSON Schema document, matching jive-abstract-library's dev server. */
export function renderPackageSchema(schema: Schema.Top): string {
  const document = JsonSchema.toDocumentDraft07(Schema.toJsonSchemaDocument(schema));
  const rendered = banGeneratedFields(
    allowAdditionalProperties(
      withMetaSchema(
        normalizeArrays({
          ...document.schema,
          ...(Object.keys(document.definitions).length === 0 ? {} : { definitions: document.definitions }),
        }),
      ),
    ),
  );
  return `${Formatter.formatJson(rendered, { space: 2 })}\n`;
}

function fsOp<A>(effect: Effect.Effect<A, { readonly message: string }>): Effect.Effect<A, string> {
  return pipe(
    effect,
    Effect.mapError((error) => error.message),
  );
}

/** Writes `package.schema.json` in `rootDir` when missing or changed, returning whether the file changed. */
export function writePackageSchema(input: { readonly rootDir: string; readonly schema: Schema.Top }): Effect.Effect<boolean, string, FileSystem.FileSystem> {
  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const schemaPath = resolve(input.rootDir, PACKAGE_SCHEMA_FILE);
    const rendered = renderPackageSchema(input.schema);
    const maybePrevious = (yield* fsOp(fs.exists(schemaPath))) ? Option.some(yield* fsOp(fs.readFileString(schemaPath))) : Option.none();
    const changed = !Option.contains(maybePrevious, rendered);
    if (changed) {
      yield* fsOp(fs.writeFileString(schemaPath, rendered));
    }
    return changed;
  });
}

/**
 * Verifies that `package.json` points `"$schema"` at `"./package.schema.json"` and that `package.schema.json`
 * exists and matches the current rendered schema.
 */
export function verifyPackageSchema(input: {
  readonly rootDir: string;
  readonly packageJson: { readonly $schema: string };
  readonly schema: Schema.Top;
}): Effect.Effect<void, string, FileSystem.FileSystem> {
  return Effect.gen(function* () {
    if (input.packageJson.$schema !== PACKAGE_SCHEMA_REF) {
      return yield* Effect.fail(
        `${PACKAGE_JSON_FILE} must set "$schema": "${PACKAGE_SCHEMA_REF}" (found ${JSON.stringify(input.packageJson.$schema)}). Update ${PACKAGE_JSON_FILE} or run \`bun run dev\`.`,
      );
    }
    const fs = yield* FileSystem.FileSystem;
    const schemaPath = resolve(input.rootDir, PACKAGE_SCHEMA_FILE);
    if (!(yield* fsOp(fs.exists(schemaPath)))) {
      return yield* Effect.fail(`${PACKAGE_SCHEMA_FILE} is missing. Run \`bun run jive:cicd:build\` (or \`bun run dev\`) to generate it.`);
    }
    const actual = yield* fsOp(fs.readFileString(schemaPath));
    const expected = renderPackageSchema(input.schema);
    if (actual !== expected) {
      return yield* Effect.fail(
        `${PACKAGE_SCHEMA_FILE} is out of date with ${PACKAGE_JSON_FILE} and the abstract's schema. Run \`bun run jive:cicd:build\` (or \`bun run dev\`) to refresh it.`,
      );
    }
  });
}
