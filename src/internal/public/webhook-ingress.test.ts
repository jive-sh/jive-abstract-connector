import { describe, expect, test } from "bun:test";
import { Result, Schema } from "effect";
import {
  decodeWebhookIngressDescriptor,
  edgeVerificationRulesOf,
  EdgeVerificationRuleSchema,
  encodeWebhookIngressDescriptor,
  MAX_WEBHOOK_BODY_BYTES,
  validateWebhookIngressDescriptor,
  WebhookHandshakeSchema,
  WebhookIngressDescriptorSchema,
  type EdgeVerificationRule,
  type WebhookIngressDescriptor,
} from "./webhook-ingress";

const DISCORD_HEX_PUBLIC_KEY = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
const RAW_32_BYTE_BASE64_PUBLIC_KEY = btoa(String.fromCharCode(...Array.from({ length: 32 }, (_, i) => i)));
const SPKI_44_BYTE_BASE64_PUBLIC_KEY = btoa(String.fromCharCode(...Array.from({ length: 44 }, (_, i) => i)));

const githubEdgeRule: EdgeVerificationRule = {
  kind: "ip-allowlist-feed",
  url: "https://api.github.com/meta",
  jsonPath: ["hooks"],
  refreshIntervalSeconds: 3600,
};

const githubDescriptor: WebhookIngressDescriptor = {
  connector: "github",
  edgeVerify: githubEdgeRule,
  handshake: {
    kind: "header-equals-ok",
    header: "x-github-event",
    value: "ping",
  },
  routingKey: { from: "jsonPath", path: ["installation", "id"] },
  deliveryId: { from: "header", name: "x-github-delivery" },
  maxBodyBytes: 1_048_576,
};

const stripeDescriptor: WebhookIngressDescriptor = {
  connector: "stripe",
  edgeVerify: {
    kind: "ip-allowlist-feed",
    url: "https://stripe.com/files/ips/ips_webhooks.json",
    jsonPath: ["WEBHOOKS"],
    refreshIntervalSeconds: 3600,
  },
  routingKey: { from: "jsonPath", path: ["account"] },
  deliveryId: { from: "jsonPath", path: ["id"] },
  maxBodyBytes: 1_048_576,
};

const linearDescriptor: WebhookIngressDescriptor = {
  connector: "linear",
  edgeVerify: {
    kind: "ip-allowlist-feed",
    url: "https://linear.app/.well-known/appspecific/app.linear.ips.json",
    jsonPath: ["ips"],
    refreshIntervalSeconds: 1800,
  },
  routingKey: { from: "jsonPath", path: ["organizationId"] },
  deliveryId: { from: "header", name: "linear-delivery" },
  maxBodyBytes: 524_288,
};

const slackDescriptor: WebhookIngressDescriptor = {
  connector: "slack",
  edgeVerify: {
    kind: "mtls-client-cert",
    allowedSans: ["platform-tls-client.slack.com"],
  },
  handshake: {
    kind: "json-field-echo",
    matchPath: ["type"],
    matchValue: "url_verification",
    echoPath: ["challenge"],
  },
  routingKey: { from: "jsonPath", path: ["team_id"] },
  deliveryId: { from: "jsonPath", path: ["event_id"] },
  maxBodyBytes: 1_048_576,
};

const discordDescriptor: WebhookIngressDescriptor = {
  connector: "discord",
  edgeVerify: {
    kind: "ed25519-public-key",
    signatureHeader: "x-signature-ed25519",
    timestampHeader: "x-signature-timestamp",
    encoding: "hex",
    signedTemplate: "${timestamp}${body}",
    publicKey: DISCORD_HEX_PUBLIC_KEY,
  },
  handshake: {
    kind: "json-literal",
    matchPath: ["type"],
    matchValue: 1,
    responseBody: { type: 1 },
  },
  routingKey: { from: "jsonPath", path: ["guild_id"] },
  deliveryId: { from: "jsonPath", path: ["id"] },
  maxBodyBytes: 1_048_576,
};

const staticCidrsDescriptor: WebhookIngressDescriptor = {
  connector: "custom-static-webhook",
  edgeVerify: [
    {
      kind: "ip-allowlist-static",
      cidrs: ["140.82.112.0/20", "192.0.2.1/32", "2a0a:a440::/29", "::1/128", "::ffff:192.0.2.0/120"],
    },
    {
      kind: "ed25519-public-key",
      signatureHeader: "x-signature",
      timestampHeader: "x-timestamp",
      encoding: "base64",
      signedTemplate: "${timestamp}.${body}",
      publicKey: RAW_32_BYTE_BASE64_PUBLIC_KEY,
    },
  ],
  routingKey: { from: "header", name: "x-tenant-id" },
  deliveryId: { from: "header", name: "x-delivery-id" },
  maxBodyBytes: MAX_WEBHOOK_BODY_BYTES,
};

describe("WebhookIngressDescriptorSchema", () => {
  test.each([
    { name: "GitHub (ip-allowlist-feed + header-equals-ok)", descriptor: githubDescriptor },
    { name: "Stripe (ip-allowlist-feed, no handshake)", descriptor: stripeDescriptor },
    { name: "Linear (ip-allowlist-feed)", descriptor: linearDescriptor },
    { name: "Slack (mtls-client-cert + json-field-echo)", descriptor: slackDescriptor },
    { name: "Discord (ed25519-public-key hex + json-literal)", descriptor: discordDescriptor },
    { name: "Combined static CIDRs (IPv4 + IPv6) + Ed25519 base64", descriptor: staticCidrsDescriptor },
  ])("accepts and round-trips $name", ({ descriptor }) => {
    const validated = validateWebhookIngressDescriptor(descriptor);
    expect(validated).toEqual(Result.succeed(descriptor));
    const decoded = decodeWebhookIngressDescriptor(descriptor);
    expect(decoded).toEqual(descriptor);
    const encoded = encodeWebhookIngressDescriptor(decoded);
    expect(encoded).toEqual(descriptor);
    expect(Schema.is(WebhookIngressDescriptorSchema)(encoded)).toBe(true);
  });

  test("accepts base64 SPKI 44-byte Ed25519 public keys and boolean handshake matchValue", () => {
    expect(
      Schema.is(EdgeVerificationRuleSchema)({
        kind: "ed25519-public-key",
        signatureHeader: "x-sig",
        timestampHeader: "x-ts",
        encoding: "base64",
        signedTemplate: "${timestamp}${body}",
        publicKey: SPKI_44_BYTE_BASE64_PUBLIC_KEY,
      }),
    ).toBe(true);
    expect(
      Schema.is(WebhookHandshakeSchema)({
        kind: "json-literal",
        matchPath: ["ping"],
        matchValue: true,
        responseBody: { ok: true },
      }),
    ).toBe(true);
  });

  test("normalizes single and array edgeVerify rules via edgeVerificationRulesOf", () => {
    expect(edgeVerificationRulesOf(githubDescriptor)).toEqual([githubEdgeRule]);
    expect(edgeVerificationRulesOf(staticCidrsDescriptor)).toHaveLength(2);
  });

  describe("rejects invalid descriptors", () => {
    test.each([
      {
        name: "non-HTTPS http:// feed URL",
        candidate: {
          ...githubDescriptor,
          edgeVerify: { kind: "ip-allowlist-feed", url: "http://api.github.com/meta", jsonPath: ["hooks"], refreshIntervalSeconds: 3600 },
        },
      },
      {
        name: "HTTPS feed URL with embedded credentials",
        candidate: {
          ...githubDescriptor,
          edgeVerify: { kind: "ip-allowlist-feed", url: "https://user:secret@api.github.com/meta", jsonPath: ["hooks"], refreshIntervalSeconds: 3600 },
        },
      },
      {
        name: "malformed feed URL",
        candidate: {
          ...githubDescriptor,
          edgeVerify: { kind: "ip-allowlist-feed", url: "not-a-url", jsonPath: ["hooks"], refreshIntervalSeconds: 3600 },
        },
      },
      {
        name: "empty ip-allowlist-feed jsonPath",
        candidate: {
          ...githubDescriptor,
          edgeVerify: { kind: "ip-allowlist-feed", url: "https://api.github.com/meta", jsonPath: [], refreshIntervalSeconds: 3600 },
        },
      },
      {
        name: "prototype-polluting jsonPath segment",
        candidate: {
          ...githubDescriptor,
          edgeVerify: { kind: "ip-allowlist-feed", url: "https://api.github.com/meta", jsonPath: ["__proto__"], refreshIntervalSeconds: 3600 },
        },
      },
      {
        name: "zero refreshIntervalSeconds",
        candidate: {
          ...githubDescriptor,
          edgeVerify: { kind: "ip-allowlist-feed", url: "https://api.github.com/meta", jsonPath: ["hooks"], refreshIntervalSeconds: 0 },
        },
      },
      {
        name: "fractional refreshIntervalSeconds",
        candidate: {
          ...githubDescriptor,
          edgeVerify: { kind: "ip-allowlist-feed", url: "https://api.github.com/meta", jsonPath: ["hooks"], refreshIntervalSeconds: 12.5 },
        },
      },
      {
        name: "empty ip-allowlist-static cidrs",
        candidate: {
          ...githubDescriptor,
          edgeVerify: { kind: "ip-allowlist-static", cidrs: [] },
        },
      },
      {
        name: "IPv4 CIDR with prefix > 32",
        candidate: {
          ...githubDescriptor,
          edgeVerify: { kind: "ip-allowlist-static", cidrs: ["192.0.2.1/33"] },
        },
      },
      {
        name: "IPv4 CIDR with out-of-range octet",
        candidate: {
          ...githubDescriptor,
          edgeVerify: { kind: "ip-allowlist-static", cidrs: ["256.0.0.1/24"] },
        },
      },
      {
        name: "IPv4 CIDR missing prefix",
        candidate: {
          ...githubDescriptor,
          edgeVerify: { kind: "ip-allowlist-static", cidrs: ["192.0.2.1"] },
        },
      },
      {
        name: "IPv6 CIDR with prefix > 128",
        candidate: {
          ...githubDescriptor,
          edgeVerify: { kind: "ip-allowlist-static", cidrs: ["2a0a:a440::/129"] },
        },
      },
      {
        name: "IPv6 CIDR with multiple :: compressions",
        candidate: {
          ...githubDescriptor,
          edgeVerify: { kind: "ip-allowlist-static", cidrs: ["2a0a::a440::/64"] },
        },
      },
      {
        name: "empty mtls-client-cert allowedSans",
        candidate: {
          ...slackDescriptor,
          edgeVerify: { kind: "mtls-client-cert", allowedSans: [] },
        },
      },
      {
        name: "whitespace mtls-client-cert SAN",
        candidate: {
          ...slackDescriptor,
          edgeVerify: { kind: "mtls-client-cert", allowedSans: ["platform tls.slack.com"] },
        },
      },
      {
        name: "invalid ed25519 publicKey",
        candidate: {
          ...discordDescriptor,
          edgeVerify: { ...discordDescriptor.edgeVerify, publicKey: "not-a-valid-key" },
        },
      },
      {
        name: "invalid ed25519 signatureHeader",
        candidate: {
          ...discordDescriptor,
          edgeVerify: { ...discordDescriptor.edgeVerify, signatureHeader: "bad header name" },
        },
      },
      {
        name: "empty edgeVerify array",
        candidate: {
          ...githubDescriptor,
          edgeVerify: [],
        },
      },
      {
        name: "uppercase connector slug",
        candidate: { ...githubDescriptor, connector: "GitHub" },
      },
      {
        name: "underscore connector slug",
        candidate: { ...githubDescriptor, connector: "git_hub" },
      },
      {
        name: "leading hyphen connector slug",
        candidate: { ...githubDescriptor, connector: "-github" },
      },
      {
        name: "empty connector slug",
        candidate: { ...githubDescriptor, connector: "" },
      },
      {
        name: "zero maxBodyBytes",
        candidate: { ...githubDescriptor, maxBodyBytes: 0 },
      },
      {
        name: "negative maxBodyBytes",
        candidate: { ...githubDescriptor, maxBodyBytes: -100 },
      },
      {
        name: "fractional maxBodyBytes",
        candidate: { ...githubDescriptor, maxBodyBytes: 1024.5 },
      },
      {
        name: "oversize maxBodyBytes (> 10 MiB)",
        candidate: { ...githubDescriptor, maxBodyBytes: MAX_WEBHOOK_BODY_BYTES + 1 },
      },
      {
        name: "empty routingKey jsonPath",
        candidate: { ...githubDescriptor, routingKey: { from: "jsonPath", path: [] } },
      },
      {
        name: "invalid deliveryId header name",
        candidate: { ...githubDescriptor, deliveryId: { from: "header", name: "bad header" } },
      },
      {
        name: "empty handshake echoPath",
        candidate: {
          ...slackDescriptor,
          handshake: { kind: "json-field-echo", matchPath: ["type"], matchValue: "url_verification", echoPath: [] },
        },
      },
      {
        name: "NaN handshake matchValue",
        candidate: {
          ...discordDescriptor,
          handshake: { kind: "json-literal", matchPath: ["type"], matchValue: Number.NaN, responseBody: { type: 1 } },
        },
      },
    ])("rejects $name", ({ candidate }) => {
      expect(Result.isFailure(validateWebhookIngressDescriptor(candidate))).toBe(true);
      expect(Schema.is(WebhookIngressDescriptorSchema)(candidate)).toBe(false);
      expect(() => decodeWebhookIngressDescriptor(candidate)).toThrow();
    });
  });
});
