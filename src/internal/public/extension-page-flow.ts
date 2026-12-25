import { v } from "convex/values";
import { Result, Schema, SchemaIssue } from "effect";

/**
 * Declarative, MV3-safe extension page-flow DSL shared by connectors (`jive-connector-*`), the connector build
 * (`jive-connector cicd build`), `@jive-sh/app`, and `@jive-sh/extension`.
 *
 * A flow describes page guidance and allow-listed actions as structured data — never raw JavaScript or `eval` — so
 * connectors can declare browser flows at build time and `@jive-sh/extension` can validate and execute them fail-closed
 * at runtime.
 */

/**
 * Words and phrases indicating a destructive or session-ending action. Every `click` step is refused statically during
 * flow validation and again at extension runtime if the control's accessible label matches any of these terms.
 */
export const FORBIDDEN_CLICK_TERMS = [
  "remove",
  "delete",
  "disable",
  "turn off",
  "deactivate",
  "reset",
  "revoke",
  "replace",
  "sign out",
  "log out",
] as const;

export type ForbiddenClickTerm = (typeof FORBIDDEN_CLICK_TERMS)[number];

/**
 * Closed allow-list of non-secret template variables a declarative flow may interpolate via `{{name}}` placeholders.
 * Arbitrary secrets (passwords, tokens, private keys, environment variables) are never permitted.
 */
export const SAFE_TEMPLATE_VARIABLES = [
  "organization",
  "passkeyLabel",
  "account",
  "scope",
  "tokenName",
] as const;

export type SafeTemplateVariable = (typeof SAFE_TEMPLATE_VARIABLES)[number];

/** Standard accessible roles a step may narrow a control match to (never CSS selectors). */
export const ACCESSIBLE_CONTROL_ROLES = [
  "button",
  "link",
  "tab",
  "menuitem",
  "radio",
  "checkbox",
  "textbox",
  "combobox",
  "listbox",
  "heading",
] as const;

export type AccessibleControlRole = (typeof ACCESSIBLE_CONTROL_ROLES)[number];

export type LabelMatchMode = "exact" | "contains" | "prefix";

/** Structured accessible-name or visible-text matcher (avoids arbitrary regular expressions and ReDoS). */
export interface LabelMatcher {
  readonly match: LabelMatchMode;
  readonly text: string;
}

/** Condition a `waitFor`, `guide`, or `done` step waits for on an allowed page. */
export type WaitForCondition =
  | {
      readonly kind: "urlPath";
      /** Optional origin from the flow's `allowedOrigins`; defaults to any allowed origin of the flow. */
      readonly origin?: string;
      readonly match: LabelMatchMode;
      readonly path: string;
    }
  | {
      readonly kind: "text";
      readonly matcher: LabelMatcher;
      readonly headingOnly?: boolean;
    }
  | {
      readonly kind: "control";
      readonly label: LabelMatcher;
      readonly role?: AccessibleControlRole;
      readonly section?: LabelMatcher;
    };

/** Optional visible element to highlight alongside a `guide` banner. */
export interface GuideHighlight {
  readonly label: LabelMatcher;
  readonly role?: AccessibleControlRole;
  readonly section?: LabelMatcher;
}

export type SecurityKeyCeremonyKind = "create" | "get";

/** WebAuthn ceremony parameters armed in `@jive-sh/extension`'s security-key hook for the active organization. */
export interface SecurityKeyCeremony {
  readonly kind: SecurityKeyCeremonyKind;
  readonly rpId: string;
}

export interface OpenStep {
  readonly kind: "open";
  /** HTTPS URL on one of the flow's `allowedOrigins`, with no credentials and only safe template variables in path/query/hash. */
  readonly url: string;
}

export interface WaitForStep {
  readonly kind: "waitFor";
  readonly condition: WaitForCondition;
  /** Optional wait timeout in milliseconds (`1_000` to `600_000`). */
  readonly timeoutMs?: number;
}

export interface GuideStep {
  readonly kind: "guide";
  readonly title: string;
  readonly message: string;
  readonly highlight?: GuideHighlight;
  readonly waitFor?: WaitForCondition;
}

export interface ClickStep {
  readonly kind: "click";
  readonly label: LabelMatcher;
  readonly role?: AccessibleControlRole;
  readonly section?: LabelMatcher;
}

export interface FillStep {
  readonly kind: "fill";
  readonly label: LabelMatcher;
  /** Literal value or template containing only allow-listed `{{variable}}` placeholders from `SAFE_TEMPLATE_VARIABLES`. */
  readonly value: string;
  readonly section?: LabelMatcher;
}

export interface SelectStep {
  readonly kind: "select";
  readonly label: LabelMatcher;
  readonly option: LabelMatcher;
  readonly section?: LabelMatcher;
}

export interface SecurityKeyStep {
  readonly kind: "securityKey";
  readonly ceremony: SecurityKeyCeremony;
}

export interface DoneStep {
  readonly kind: "done";
  readonly condition?: WaitForCondition;
  readonly signal?: string;
}

export type ExtensionPageFlowStep =
  | OpenStep
  | WaitForStep
  | GuideStep
  | ClickStep
  | FillStep
  | SelectStep
  | SecurityKeyStep
  | DoneStep;

/**
 * A connector's declarative, MV3-safe browser page flow. `@jive-sh/app` reads `requiresSecurityKey` and
 * `mobilePasskeyProviderSupported` to prompt desktop web users to install the Jive extension or mobile users to
 * enable the Jive Passkey Provider, and `@jive-sh/extension` validates and runs `steps` strictly within `allowedOrigins`.
 */
export interface ExtensionPageFlow {
  readonly id: string;
  readonly title: string;
  readonly allowedOrigins: ReadonlyArray<string>;
  readonly steps: ReadonlyArray<ExtensionPageFlowStep>;
  readonly requiresSecurityKey?: boolean;
  readonly mobilePasskeyProviderSupported?: boolean;
}

// ---------------------------------------------------------------------------------------------------------------
// Convex validators

export const labelMatchMode = v.union(v.literal("exact"), v.literal("contains"), v.literal("prefix"));

export const labelMatcher = v.object({
  match: labelMatchMode,
  text: v.string(),
});

export const accessibleControlRole = v.union(
  v.literal("button"),
  v.literal("link"),
  v.literal("tab"),
  v.literal("menuitem"),
  v.literal("radio"),
  v.literal("checkbox"),
  v.literal("textbox"),
  v.literal("combobox"),
  v.literal("listbox"),
  v.literal("heading"),
);

export const waitForCondition = v.union(
  v.object({
    kind: v.literal("urlPath"),
    origin: v.optional(v.string()),
    match: labelMatchMode,
    path: v.string(),
  }),
  v.object({
    kind: v.literal("text"),
    matcher: labelMatcher,
    headingOnly: v.optional(v.boolean()),
  }),
  v.object({
    kind: v.literal("control"),
    label: labelMatcher,
    role: v.optional(accessibleControlRole),
    section: v.optional(labelMatcher),
  }),
);

export const extensionPageFlowStep = v.union(
  v.object({
    kind: v.literal("open"),
    url: v.string(),
  }),
  v.object({
    kind: v.literal("waitFor"),
    condition: waitForCondition,
    timeoutMs: v.optional(v.number()),
  }),
  v.object({
    kind: v.literal("guide"),
    title: v.string(),
    message: v.string(),
    highlight: v.optional(
      v.object({
        label: labelMatcher,
        role: v.optional(accessibleControlRole),
        section: v.optional(labelMatcher),
      }),
    ),
    waitFor: v.optional(waitForCondition),
  }),
  v.object({
    kind: v.literal("click"),
    label: labelMatcher,
    role: v.optional(accessibleControlRole),
    section: v.optional(labelMatcher),
  }),
  v.object({
    kind: v.literal("fill"),
    label: labelMatcher,
    value: v.string(),
    section: v.optional(labelMatcher),
  }),
  v.object({
    kind: v.literal("select"),
    label: labelMatcher,
    option: labelMatcher,
    section: v.optional(labelMatcher),
  }),
  v.object({
    kind: v.literal("securityKey"),
    ceremony: v.object({
      kind: v.union(v.literal("create"), v.literal("get")),
      rpId: v.string(),
    }),
  }),
  v.object({
    kind: v.literal("done"),
    condition: v.optional(waitForCondition),
    signal: v.optional(v.string()),
  }),
);

export const extensionPageFlow = v.object({
  id: v.string(),
  title: v.string(),
  allowedOrigins: v.array(v.string()),
  steps: v.array(extensionPageFlowStep),
  requiresSecurityKey: v.optional(v.boolean()),
  mobilePasskeyProviderSupported: v.optional(v.boolean()),
});

// ---------------------------------------------------------------------------------------------------------------
// Effect schemas

export const LabelMatchModeSchema = Schema.Literals(["exact", "contains", "prefix"]);

export const LabelMatcherSchema = Schema.Struct({
  match: LabelMatchModeSchema,
  text: Schema.String,
});

export const AccessibleControlRoleSchema = Schema.Literals(ACCESSIBLE_CONTROL_ROLES);

export const WaitForConditionSchema = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("urlPath"),
    origin: Schema.optionalKey(Schema.String),
    match: LabelMatchModeSchema,
    path: Schema.String,
  }),
  Schema.Struct({
    kind: Schema.Literal("text"),
    matcher: LabelMatcherSchema,
    headingOnly: Schema.optionalKey(Schema.Boolean),
  }),
  Schema.Struct({
    kind: Schema.Literal("control"),
    label: LabelMatcherSchema,
    role: Schema.optionalKey(AccessibleControlRoleSchema),
    section: Schema.optionalKey(LabelMatcherSchema),
  }),
]);

const GuideHighlightSchema = Schema.Struct({
  label: LabelMatcherSchema,
  role: Schema.optionalKey(AccessibleControlRoleSchema),
  section: Schema.optionalKey(LabelMatcherSchema),
});

export const ExtensionPageFlowStepSchema = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("open"),
    url: Schema.String,
  }),
  Schema.Struct({
    kind: Schema.Literal("waitFor"),
    condition: WaitForConditionSchema,
    timeoutMs: Schema.optionalKey(Schema.Number),
  }),
  Schema.Struct({
    kind: Schema.Literal("guide"),
    title: Schema.String,
    message: Schema.String,
    highlight: Schema.optionalKey(GuideHighlightSchema),
    waitFor: Schema.optionalKey(WaitForConditionSchema),
  }),
  Schema.Struct({
    kind: Schema.Literal("click"),
    label: LabelMatcherSchema,
    role: Schema.optionalKey(AccessibleControlRoleSchema),
    section: Schema.optionalKey(LabelMatcherSchema),
  }),
  Schema.Struct({
    kind: Schema.Literal("fill"),
    label: LabelMatcherSchema,
    value: Schema.String,
    section: Schema.optionalKey(LabelMatcherSchema),
  }),
  Schema.Struct({
    kind: Schema.Literal("select"),
    label: LabelMatcherSchema,
    option: LabelMatcherSchema,
    section: Schema.optionalKey(LabelMatcherSchema),
  }),
  Schema.Struct({
    kind: Schema.Literal("securityKey"),
    ceremony: Schema.Struct({
      kind: Schema.Literals(["create", "get"]),
      rpId: Schema.String,
    }),
  }),
  Schema.Struct({
    kind: Schema.Literal("done"),
    condition: Schema.optionalKey(WaitForConditionSchema),
    signal: Schema.optionalKey(Schema.String),
  }),
]);

export const ExtensionPageFlowSchema = Schema.Struct({
  id: Schema.String,
  title: Schema.String,
  allowedOrigins: Schema.Array(Schema.String),
  steps: Schema.Array(ExtensionPageFlowStepSchema),
  requiresSecurityKey: Schema.optionalKey(Schema.Boolean),
  mobilePasskeyProviderSupported: Schema.optionalKey(Schema.Boolean),
});

// ---------------------------------------------------------------------------------------------------------------
// Validation and runtime safety helpers

const formatSchemaError = SchemaIssue.makeFormatterDefault();

const SAFE_TEMPLATE_VARIABLE_SET: ReadonlySet<string> = new Set(SAFE_TEMPLATE_VARIABLES);
const FLOW_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
const SIGNAL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,99}$/;
const CONTROL_CHARS = /[\x00-\x1f\x7f\u00ad\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]/;
const TEMPLATE_TOKEN = /\{\{([A-Za-z0-9_]+)\}\}/g;
const DOMAIN_RP_ID_PATTERN = /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;
const ALL_DIGITS = /^\d+$/;
const MIN_WAIT_TIMEOUT_MS = 1_000;
const MAX_WAIT_TIMEOUT_MS = 600_000;

const FORBIDDEN_CLICK_MATCHERS: ReadonlyArray<{ readonly term: ForbiddenClickTerm; readonly pattern: RegExp }> = [
  { term: "remove", pattern: /\bremove\b/i },
  { term: "delete", pattern: /\bdelete\b/i },
  { term: "disable", pattern: /\bdisable\b/i },
  { term: "turn off", pattern: /\bturn[\s_-]+off\b/i },
  { term: "deactivate", pattern: /\bdeactivate\b/i },
  { term: "reset", pattern: /\breset\b/i },
  { term: "revoke", pattern: /\brevoke\b/i },
  { term: "replace", pattern: /\breplace\b/i },
  { term: "sign out", pattern: /\bsign[\s_-]*out\b/i },
  { term: "log out", pattern: /\blog[\s_-]*out\b/i },
];

const normalizeSpaces = (text: string): string => text.replace(/\s+/g, " ").trim();

const findForbiddenClickTerm = (label: string): ForbiddenClickTerm | undefined => {
  const normalized = normalizeSpaces(label);
  for (const { term, pattern } of FORBIDDEN_CLICK_MATCHERS) {
    if (pattern.test(normalized)) return term;
  }
  return undefined;
};

/**
 * Returns `true` when `label` names a forbidden destructive or session-ending action (`FORBIDDEN_CLICK_TERMS`).
 * Shared by static flow validation and `@jive-sh/extension`'s runtime click guard.
 */
export const isForbiddenClickLabel = (label: string): boolean => findForbiddenClickTerm(label) !== undefined;

const parseCanonicalHttpsOrigin = (origin: string): URL | undefined => {
  if (origin.length === 0 || CONTROL_CHARS.test(origin) || /\s/.test(origin) || origin.includes("\\")) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(origin);
  } catch {
    return undefined;
  }
  if (
    parsed.protocol !== "https:"
    || parsed.username !== ""
    || parsed.password !== ""
    || parsed.hostname === ""
    || parsed.hostname.includes("*")
    || parsed.origin !== origin
  ) {
    return undefined;
  }
  return parsed;
};

const isValidDomainRpId = (rpId: string): boolean => {
  if (!DOMAIN_RP_ID_PATTERN.test(rpId)) return false;
  const labels = rpId.split(".");
  const lastLabel = labels[labels.length - 1];
  return lastLabel !== undefined && !ALL_DIGITS.test(lastLabel);
};

/**
 * Checks the WebAuthn RP ID boundary against `allowedOrigins`: `rpId` must be a valid lowercase registrable domain
 * (never an IP address, single label, scheme, or port) and at least one canonical HTTPS origin in `allowedOrigins`
 * must have a hostname equal to `rpId` or a subdomain of `.rpId`.
 */
export const isValidRpIdForOrigins = (rpId: string, allowedOrigins: ReadonlyArray<string>): boolean => {
  if (!isValidDomainRpId(rpId)) return false;
  for (const origin of allowedOrigins) {
    const parsed = parseCanonicalHttpsOrigin(origin);
    if (parsed === undefined) continue;
    if (parsed.hostname === rpId || parsed.hostname.endsWith(`.${rpId}`)) return true;
  }
  return false;
};

const validateTemplatePlaceholders = (text: string, field: string): string | undefined => {
  const disallowed: Array<string> = [];
  const remainder = text.replace(TEMPLATE_TOKEN, (_whole, name: string) => {
    if (!SAFE_TEMPLATE_VARIABLE_SET.has(name)) disallowed.push(name);
    return "";
  });
  if (disallowed.length > 0) {
    return `${field} uses disallowed template variable(s): ${disallowed.join(", ")} (allowed: ${SAFE_TEMPLATE_VARIABLES.join(", ")})`;
  }
  if (remainder.includes("{{") || remainder.includes("}}")) {
    return `${field} has malformed template braces`;
  }
  return undefined;
};

const stripTemplatePlaceholders = (text: string): string => text.replace(TEMPLATE_TOKEN, "");

/**
 * Interpolates allow-listed `{{variable}}` placeholders from `SAFE_TEMPLATE_VARIABLES` into `template`.
 * Fails closed on disallowed variables, malformed braces, or missing required values.
 */
export const renderFlowTemplate = (
  template: string,
  variables: Readonly<Partial<Record<SafeTemplateVariable, string>>>,
): Result.Result<string, string> => {
  const placeholderError = validateTemplatePlaceholders(template, "template");
  if (placeholderError !== undefined) return Result.fail(placeholderError);
  let missing: string | undefined;
  const rendered = template.replace(TEMPLATE_TOKEN, (_whole, name: string) => {
    const value = variables[name as SafeTemplateVariable];
    if (value === undefined) {
      missing ??= name;
      return "";
    }
    return value;
  });
  if (missing !== undefined) return Result.fail(`Missing template variable: ${missing}`);
  return Result.succeed(rendered);
};

const hasPathTraversal = (pathWithOptionalQuery: string): boolean => {
  const pathOnly = pathWithOptionalQuery.split(/[?#]/, 1)[0] ?? "";
  if (/%2e/i.test(pathOnly)) return true;
  return pathOnly.split("/").some((segment) => segment === "." || segment === "..");
};

const validateOpenUrl = (url: string, allowedOriginSet: ReadonlySet<string>, field: string): string | undefined => {
  if (url.length === 0 || CONTROL_CHARS.test(url) || /\s/.test(url) || url.includes("\\")) {
    return `${field} must be a valid HTTPS URL without whitespace, backslashes, or control characters`;
  }
  if (!url.startsWith("https://")) {
    return `${field} must use the https:// scheme`;
  }
  const withoutScheme = url.slice("https://".length);
  const authorityEnd = withoutScheme.search(/[/?#]/);
  const authority = authorityEnd === -1 ? withoutScheme : withoutScheme.slice(0, authorityEnd);
  const rest = authorityEnd === -1 ? "" : withoutScheme.slice(authorityEnd);
  if (authority.length === 0) return `${field} must specify a hostname`;
  if (authority.includes("@")) return `${field} must not include credentials`;
  if (authority.includes("{") || authority.includes("}")) {
    return `${field} must not use template variables in its origin`;
  }
  const placeholderError = validateTemplatePlaceholders(rest, field);
  if (placeholderError !== undefined) return placeholderError;
  if (hasPathTraversal(rest)) return `${field} must not contain relative path segments`;

  const substituted = `https://${authority}${rest.replace(TEMPLATE_TOKEN, "placeholder")}`;
  let parsed: URL;
  try {
    parsed = new URL(substituted);
  } catch {
    return `${field} is not a valid HTTPS URL`;
  }
  if (parsed.protocol !== "https:" || parsed.username !== "" || parsed.password !== "" || parsed.hostname === "") {
    return `${field} must be a valid HTTPS URL without credentials`;
  }
  if (!allowedOriginSet.has(parsed.origin)) {
    return `${field} origin "${parsed.origin}" is not in allowedOrigins`;
  }
  return undefined;
};

const validateLabelMatcher = (matcher: LabelMatcher, field: string): string | undefined => {
  if (CONTROL_CHARS.test(matcher.text) || normalizeSpaces(matcher.text).length === 0) {
    return `${field}.text must be a non-empty string without control characters`;
  }
  return validateTemplatePlaceholders(matcher.text, `${field}.text`);
};

const validateWaitForCondition = (
  condition: WaitForCondition,
  allowedOriginSet: ReadonlySet<string>,
  field: string,
): string | undefined => {
  switch (condition.kind) {
    case "urlPath": {
      if (condition.origin !== undefined) {
        if (parseCanonicalHttpsOrigin(condition.origin) === undefined) {
          return `${field}.origin "${condition.origin}" must be a canonical HTTPS origin`;
        }
        if (!allowedOriginSet.has(condition.origin)) {
          return `${field}.origin "${condition.origin}" is not in allowedOrigins`;
        }
      }
      if (condition.path.length === 0 || CONTROL_CHARS.test(condition.path) || /\s/.test(condition.path) || condition.path.includes("\\")) {
        return `${field}.path must be a non-empty URL path without whitespace, backslashes, or control characters`;
      }
      if ((condition.match === "exact" || condition.match === "prefix") && !condition.path.startsWith("/")) {
        return `${field}.path must start with "/" when match is "${condition.match}"`;
      }
      const placeholderError = validateTemplatePlaceholders(condition.path, `${field}.path`);
      if (placeholderError !== undefined) return placeholderError;
      if (hasPathTraversal(condition.path)) return `${field}.path must not contain relative path segments`;
      return undefined;
    }
    case "text":
      return validateLabelMatcher(condition.matcher, `${field}.matcher`);
    case "control": {
      const labelError = validateLabelMatcher(condition.label, `${field}.label`);
      if (labelError !== undefined) return labelError;
      if (condition.section !== undefined) {
        return validateLabelMatcher(condition.section, `${field}.section`);
      }
      return undefined;
    }
  }
};

/**
 * Validates an untrusted or declared `ExtensionPageFlow` fail-closed: enforces the schema with excess-property
 * rejection, canonical HTTPS `allowedOrigins`, non-empty `steps` ending in `done`, HTTPS `open` URLs scoped to
 * `allowedOrigins`, allow-listed template variables, forbidden destructive `click` labels, and WebAuthn `rpId`
 * boundary checks.
 */
export const validateExtensionPageFlow = (input: unknown): Result.Result<ExtensionPageFlow, string> => {
  const decoded = Schema.decodeUnknownResult(ExtensionPageFlowSchema, { onExcessProperty: "error" })(input);
  if (Result.isFailure(decoded)) {
    return Result.fail(`Invalid extension page flow: ${formatSchemaError(decoded.failure.issue)}`);
  }
  const flow = decoded.success;
  const errors: Array<string> = [];

  if (!FLOW_ID_PATTERN.test(flow.id)) {
    errors.push(`id "${flow.id}" must be 1-100 slug characters (letters, digits, '.', '_', '-')`);
  }
  if (CONTROL_CHARS.test(flow.title) || normalizeSpaces(flow.title).length === 0 || flow.title.length > 200) {
    errors.push("title must be a non-empty string up to 200 characters without control characters");
  }

  const allowedOriginSet = new Set<string>();
  if (flow.allowedOrigins.length === 0) {
    errors.push("allowedOrigins must contain at least one canonical HTTPS origin");
  } else {
    for (const [index, origin] of flow.allowedOrigins.entries()) {
      if (parseCanonicalHttpsOrigin(origin) === undefined) {
        errors.push(`allowedOrigins[${index}] ("${origin}") must be a canonical HTTPS origin (e.g. "https://www.npmjs.com")`);
      } else if (allowedOriginSet.has(origin)) {
        errors.push(`allowedOrigins[${index}] ("${origin}") is duplicated`);
      } else {
        allowedOriginSet.add(origin);
      }
    }
  }

  if (flow.steps.length === 0) {
    errors.push("steps must contain at least one step and end with a done step");
  } else {
    const lastStep = flow.steps[flow.steps.length - 1];
    if (lastStep !== undefined && lastStep.kind !== "done") {
      errors.push(`steps must end with a "done" step (found "${lastStep.kind}")`);
    }
  }

  let hasSecurityKeyStep = false;
  for (const [index, step] of flow.steps.entries()) {
    const prefix = `steps[${index}] (${step.kind})`;
    if (step.kind === "done" && index !== flow.steps.length - 1) {
      errors.push(`${prefix} must only appear as the final step`);
    }

    switch (step.kind) {
      case "open": {
        const error = validateOpenUrl(step.url, allowedOriginSet, `${prefix}.url`);
        if (error !== undefined) errors.push(error);
        break;
      }
      case "waitFor": {
        const conditionError = validateWaitForCondition(step.condition, allowedOriginSet, `${prefix}.condition`);
        if (conditionError !== undefined) errors.push(conditionError);
        if (
          step.timeoutMs !== undefined
          && (!Number.isInteger(step.timeoutMs) || step.timeoutMs < MIN_WAIT_TIMEOUT_MS || step.timeoutMs > MAX_WAIT_TIMEOUT_MS)
        ) {
          errors.push(`${prefix}.timeoutMs must be an integer between ${MIN_WAIT_TIMEOUT_MS} and ${MAX_WAIT_TIMEOUT_MS}`);
        }
        break;
      }
      case "guide": {
        if (CONTROL_CHARS.test(step.title) || normalizeSpaces(step.title).length === 0 || step.title.length > 200) {
          errors.push(`${prefix}.title must be a non-empty string up to 200 characters without control characters`);
        } else {
          const titlePlaceholderError = validateTemplatePlaceholders(step.title, `${prefix}.title`);
          if (titlePlaceholderError !== undefined) errors.push(titlePlaceholderError);
        }
        if (CONTROL_CHARS.test(step.message) || normalizeSpaces(step.message).length === 0 || step.message.length > 1_000) {
          errors.push(`${prefix}.message must be a non-empty string up to 1000 characters without control characters`);
        } else {
          const messagePlaceholderError = validateTemplatePlaceholders(step.message, `${prefix}.message`);
          if (messagePlaceholderError !== undefined) errors.push(messagePlaceholderError);
        }
        if (step.highlight !== undefined) {
          const labelError = validateLabelMatcher(step.highlight.label, `${prefix}.highlight.label`);
          if (labelError !== undefined) errors.push(labelError);
          if (step.highlight.section !== undefined) {
            const sectionError = validateLabelMatcher(step.highlight.section, `${prefix}.highlight.section`);
            if (sectionError !== undefined) errors.push(sectionError);
          }
        }
        if (step.waitFor !== undefined) {
          const waitForError = validateWaitForCondition(step.waitFor, allowedOriginSet, `${prefix}.waitFor`);
          if (waitForError !== undefined) errors.push(waitForError);
        }
        break;
      }
      case "click": {
        const labelError = validateLabelMatcher(step.label, `${prefix}.label`);
        if (labelError !== undefined) {
          errors.push(labelError);
        } else {
          const forbidden = findForbiddenClickTerm(step.label.text) ?? findForbiddenClickTerm(stripTemplatePlaceholders(step.label.text));
          if (forbidden !== undefined) {
            errors.push(`${prefix}.label matches forbidden destructive action "${forbidden}"`);
          }
        }
        if (step.section !== undefined) {
          const sectionError = validateLabelMatcher(step.section, `${prefix}.section`);
          if (sectionError !== undefined) errors.push(sectionError);
        }
        break;
      }
      case "fill": {
        const labelError = validateLabelMatcher(step.label, `${prefix}.label`);
        if (labelError !== undefined) errors.push(labelError);
        if (step.value.length === 0 || CONTROL_CHARS.test(step.value)) {
          errors.push(`${prefix}.value must be a non-empty string without control characters`);
        } else {
          const valuePlaceholderError = validateTemplatePlaceholders(step.value, `${prefix}.value`);
          if (valuePlaceholderError !== undefined) errors.push(valuePlaceholderError);
        }
        if (step.section !== undefined) {
          const sectionError = validateLabelMatcher(step.section, `${prefix}.section`);
          if (sectionError !== undefined) errors.push(sectionError);
        }
        break;
      }
      case "select": {
        const labelError = validateLabelMatcher(step.label, `${prefix}.label`);
        if (labelError !== undefined) errors.push(labelError);
        const optionError = validateLabelMatcher(step.option, `${prefix}.option`);
        if (optionError !== undefined) errors.push(optionError);
        if (step.section !== undefined) {
          const sectionError = validateLabelMatcher(step.section, `${prefix}.section`);
          if (sectionError !== undefined) errors.push(sectionError);
        }
        break;
      }
      case "securityKey": {
        hasSecurityKeyStep = true;
        if (!isValidDomainRpId(step.ceremony.rpId)) {
          errors.push(`${prefix}.ceremony.rpId ("${step.ceremony.rpId}") must be a valid lowercase registrable domain`);
        } else if (!isValidRpIdForOrigins(step.ceremony.rpId, flow.allowedOrigins)) {
          errors.push(`${prefix}.ceremony.rpId ("${step.ceremony.rpId}") is outside allowedOrigins (${flow.allowedOrigins.join(", ")})`);
        }
        break;
      }
      case "done": {
        if (step.condition !== undefined) {
          const conditionError = validateWaitForCondition(step.condition, allowedOriginSet, `${prefix}.condition`);
          if (conditionError !== undefined) errors.push(conditionError);
        }
        if (step.signal !== undefined && !SIGNAL_PATTERN.test(step.signal)) {
          errors.push(`${prefix}.signal ("${step.signal}") must be 1-100 safe identifier characters`);
        }
        break;
      }
    }
  }

  if (hasSecurityKeyStep && flow.requiresSecurityKey === false) {
    errors.push("requiresSecurityKey cannot be false when the flow contains a securityKey step");
  }

  if (errors.length > 0) {
    const label = flow.id.length > 0 ? ` "${flow.id}"` : "";
    return Result.fail(`Invalid extension page flow${label}: ${errors.join("; ")}`);
  }
  return Result.succeed(flow);
};

/** Validates a list of connector extension page flows and rejects duplicate flow IDs. */
export const validateExtensionPageFlows = (input: unknown): Result.Result<ReadonlyArray<ExtensionPageFlow>, string> => {
  if (!Array.isArray(input)) return Result.fail("Invalid extension page flows: expected an array");
  const validated: Array<ExtensionPageFlow> = [];
  const seenIds = new Set<string>();
  for (const [index, entry] of input.entries()) {
    const result = validateExtensionPageFlow(entry);
    if (Result.isFailure(result)) return Result.fail(`extensionFlows[${index}]: ${result.failure}`);
    if (seenIds.has(result.success.id)) {
      return Result.fail(`extensionFlows[${index}]: duplicate extension page flow id "${result.success.id}"`);
    }
    seenIds.add(result.success.id);
    validated.push(result.success);
  }
  return Result.succeed(validated);
};
