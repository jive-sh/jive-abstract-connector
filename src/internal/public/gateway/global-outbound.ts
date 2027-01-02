import { Option } from "effect";

/**
 * `globalOutbound` host-allowlist proxy for Cloudflare Dynamic Workers (`env.LOADER`).
 *
 * Enforces HTTPS-only, rejects embedded URL credentials, non-default ports, IPv4/IPv6 literals (including alternate
 * numeric/hex encodings), single-label hosts, `localhost`, and private/link-local/internal domains.
 * Supports exact public DNS hostnames (`api.github.com`), single-level wildcards (`*.example.com`, rejecting apex and
 * multi-level subdomains), and exact-match `maybeVerifiedConnectionHost` for dynamic-host connectors (Jira/Convex).
 * Refused requests receive HTTP `403` sanitized JSON with zero upstream calls and zero secret leakage.
 */

const DNS_LABEL_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const NUMERIC_LABEL_PATTERN = /^[0-9]+$/;
const HEX_NUMERIC_LABEL_PATTERN = /^0x[0-9a-f]+$/;
const MAX_HOSTNAME_LENGTH = 253;

function isForbiddenHostSuffix(host: string): boolean {
  if (host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal")) {
    return true;
  }
  if (host.endsWith(".home.arpa") || host.endsWith(".localdomain") || host.endsWith(".invalid")) {
    return true;
  }
  return host.endsWith(".intranet") || host.endsWith(".lan") || host.endsWith(".corp") || host.endsWith(".arpa");
}

export interface DynamicWorkerOutboundProxy {
  fetch(request: Request): Promise<Response>;
}

/**
 * Normalizes and validates a public DNS hostname for `globalOutbound` allowlisting.
 * Rejects empty/oversized hosts, IPv4/IPv6 literals (including numeric/hex encodings), single-label hosts,
 * `localhost`, and private/link-local/internal suffixes.
 */
export function normalizeSafeOutboundHost(rawHost: string): Option.Option<string> {
  const host = rawHost.trim().toLowerCase();
  if (host.length === 0 || host.length > MAX_HOSTNAME_LENGTH) {
    return Option.none();
  }
  if (host.startsWith(".") || host.endsWith(".") || host.includes("..")) {
    return Option.none();
  }
  if (host.includes(":") || host.includes("[") || host.includes("]")) {
    return Option.none();
  }
  if (host === "localhost") {
    return Option.none();
  }
  if (isForbiddenHostSuffix(host)) {
    return Option.none();
  }
  const labels = host.split(".");
  if (labels.length < 2) {
    return Option.none();
  }
  let allNumericLike = true;
  for (const label of labels) {
    if (!DNS_LABEL_PATTERN.test(label)) {
      return Option.none();
    }
    if (!NUMERIC_LABEL_PATTERN.test(label) && !HEX_NUMERIC_LABEL_PATTERN.test(label)) {
      allNumericLike = false;
    }
  }
  if (allNumericLike) {
    return Option.none();
  }
  const maybeFinalLabel = Option.fromUndefinedOr(labels[labels.length - 1]);
  if (Option.isNone(maybeFinalLabel)) {
    return Option.none();
  }
  if (NUMERIC_LABEL_PATTERN.test(maybeFinalLabel.value) || HEX_NUMERIC_LABEL_PATTERN.test(maybeFinalLabel.value)) {
    return Option.none();
  }
  return Option.some(host);
}

/** Returns `true` iff `rawHost` is a valid public DNS hostname eligible for `globalOutbound` allowlisting. */
export function isSafeOutboundHost(rawHost: string): boolean {
  return Option.isSome(normalizeSafeOutboundHost(rawHost));
}

export interface ExactAllowedHostRule {
  readonly kind: "exact";
  readonly host: string;
}

export interface WildcardAllowedHostRule {
  readonly kind: "wildcard";
  readonly baseDomain: string;
}

export type AllowedHostRule = ExactAllowedHostRule | WildcardAllowedHostRule;

/**
 * Normalizes a manifest `allowedHosts` entry supporting both exact public DNS hostnames (`api.github.com`) and
 * single-level wildcards (`*.example.com`). Rejects bare `*`, `*.tld`, multi-wildcards (`*.*.example.com`),
 * inline wildcards (`a.*.example.com`), IP literals, `localhost`, and private/link-local/internal domains.
 */
export function normalizeAllowedHostPattern(rawPattern: string): Option.Option<AllowedHostRule> {
  const trimmed = rawPattern.trim().toLowerCase();
  if (trimmed.startsWith("*.")) {
    const baseDomain = trimmed.slice(2);
    const maybeSafeBase = normalizeSafeOutboundHost(baseDomain);
    if (Option.isNone(maybeSafeBase)) {
      return Option.none();
    }
    if (maybeSafeBase.value.length + 2 > MAX_HOSTNAME_LENGTH) {
      return Option.none();
    }
    return Option.some({ kind: "wildcard", baseDomain: maybeSafeBase.value });
  }
  if (trimmed.includes("*")) {
    return Option.none();
  }
  const maybeSafeHost = normalizeSafeOutboundHost(trimmed);
  if (Option.isNone(maybeSafeHost)) {
    return Option.none();
  }
  return Option.some({ kind: "exact", host: maybeSafeHost.value });
}

/** Returns `true` iff `rawPattern` is a valid exact hostname or single-level `*.example.com` wildcard pattern. */
export function isValidAllowedHostPattern(rawPattern: string): boolean {
  return Option.isSome(normalizeAllowedHostPattern(rawPattern));
}

interface CompiledAllowedHosts {
  readonly exactHosts: ReadonlySet<string>;
  readonly wildcardBaseDomains: ReadonlySet<string>;
}

function compileAllowedHosts(allowedHosts: Iterable<string>, maybeVerifiedConnectionHost: Option.Option<string>): CompiledAllowedHosts {
  const exactHosts = new Set<string>();
  const wildcardBaseDomains = new Set<string>();
  for (const rawEntry of allowedHosts) {
    const maybeRule = normalizeAllowedHostPattern(rawEntry);
    if (Option.isNone(maybeRule)) {
      continue;
    }
    if (maybeRule.value.kind === "exact") {
      exactHosts.add(maybeRule.value.host);
    } else {
      wildcardBaseDomains.add(maybeRule.value.baseDomain);
    }
  }
  if (Option.isSome(maybeVerifiedConnectionHost)) {
    const maybeDynamicHost = normalizeSafeOutboundHost(maybeVerifiedConnectionHost.value);
    if (Option.isSome(maybeDynamicHost)) {
      exactHosts.add(maybeDynamicHost.value);
    }
  }
  return { exactHosts, wildcardBaseDomains };
}

function matchesCompiledAllowedHosts(normalizedHost: string, compiled: CompiledAllowedHosts): boolean {
  if (compiled.exactHosts.has(normalizedHost)) {
    return true;
  }
  const firstDot = normalizedHost.indexOf(".");
  if (firstDot <= 0) {
    return false;
  }
  return compiled.wildcardBaseDomains.has(normalizedHost.slice(firstDot + 1));
}

export type GlobalOutboundRefusalReason =
  | "invalid_url"
  | "insecure_scheme"
  | "credentials_not_allowed"
  | "non_default_port"
  | "forbidden_host"
  | "host_not_allowed";

export interface GlobalOutboundAllowed {
  readonly allowed: true;
  readonly host: string;
}

export interface GlobalOutboundRefused {
  readonly allowed: false;
  readonly reason: GlobalOutboundRefusalReason;
}

export type GlobalOutboundEvaluation = GlobalOutboundAllowed | GlobalOutboundRefused;

function rawHttpsAuthorityHasUserinfo(rawUrl: string): boolean {
  const schemeSeparatorIndex = rawUrl.indexOf("://");
  if (schemeSeparatorIndex < 0) {
    return false;
  }
  const afterScheme = rawUrl.slice(schemeSeparatorIndex + 3);
  let authorityEnd = afterScheme.length;
  for (let index = 0; index < afterScheme.length; index += 1) {
    const ch = afterScheme.charAt(index);
    if (ch === "/" || ch === "?" || ch === "#" || ch === "\\") {
      authorityEnd = index;
      break;
    }
  }
  const authority = afterScheme.slice(0, authorityEnd);
  return authority.includes("@");
}

function evaluateOutboundUrlWithCompiled(rawUrl: string, compiled: CompiledAllowedHosts): GlobalOutboundEvaluation {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return { allowed: false, reason: "invalid_url" };
  }
  if (parsed.protocol !== "https:") {
    return { allowed: false, reason: "insecure_scheme" };
  }
  if (parsed.username !== "" || parsed.password !== "" || rawHttpsAuthorityHasUserinfo(rawUrl)) {
    return { allowed: false, reason: "credentials_not_allowed" };
  }
  if (parsed.port !== "") {
    return { allowed: false, reason: "non_default_port" };
  }
  const maybeSafeHost = normalizeSafeOutboundHost(parsed.hostname);
  if (Option.isNone(maybeSafeHost)) {
    return { allowed: false, reason: "forbidden_host" };
  }
  if (!matchesCompiledAllowedHosts(maybeSafeHost.value, compiled)) {
    return { allowed: false, reason: "host_not_allowed" };
  }
  return { allowed: true, host: maybeSafeHost.value };
}

/** Evaluates whether `rawUrl` satisfies all `globalOutbound` security policies and exact or single-level wildcard allowlist rules. */
export function evaluateOutboundUrl(rawUrl: string, allowedHosts: ReadonlySet<string>): GlobalOutboundEvaluation {
  const compiled = compileAllowedHosts(allowedHosts, Option.none());
  return evaluateOutboundUrlWithCompiled(rawUrl, compiled);
}

export interface GlobalOutboundProxyDeps {
  readonly allowedHosts: ReadonlyArray<string>;
  readonly maybeVerifiedConnectionHost: Option.Option<string>;
  readonly upstreamFetch: (request: Request) => Promise<Response>;
}

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

function forbiddenOutboundResponse(reason: GlobalOutboundRefusalReason): Response {
  return jsonResponse(403, { ok: false, error: "outbound_host_forbidden", reason });
}

/**
 * Creates a `globalOutbound` proxy enforcing HTTPS-only, no embedded credentials, no non-default ports, no IP literals
 * or private/loopback hosts, and strict membership in `allowedHosts` (exact hosts or single-level `*.example.com`
 * wildcards, plus exact-match `maybeVerifiedConnectionHost` when provided). Refused requests receive HTTP `403` with
 * sanitized JSON and zero upstream calls.
 */
export function createGlobalOutboundProxy(deps: GlobalOutboundProxyDeps): DynamicWorkerOutboundProxy {
  const compiled = compileAllowedHosts(deps.allowedHosts, deps.maybeVerifiedConnectionHost);

  return {
    fetch: async (request: Request): Promise<Response> => {
      const evaluation = evaluateOutboundUrlWithCompiled(request.url, compiled);
      if (!evaluation.allowed) {
        return forbiddenOutboundResponse(evaluation.reason);
      }
      try {
        return await deps.upstreamFetch(request);
      } catch {
        return jsonResponse(502, { ok: false, error: "outbound_fetch_failed" });
      }
    },
  };
}
