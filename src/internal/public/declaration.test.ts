import { expect, test } from "bun:test";
import { Option, Schema } from "effect";
import { type ConnectorSignInResult, ConnectorSignInResultSchema } from "./declaration";

const Reply = Schema.fromJsonString(ConnectorSignInResultSchema);
const step = { kind: "device-code" as const, verificationUrl: "https://example.test/device", userCode: "ABCD-1234", expiresAt: 5, pollAfterMs: 1000 };

const replies: ReadonlyArray<{ readonly name: string; readonly reply: ConnectorSignInResult; readonly json: string }> = [
  {
    name: "a code to enter on a page",
    reply: { status: "waiting", requestId: "r", step: { ...step, maybeVerificationUrlComplete: Option.none() } },
    json: '{"status":"waiting","requestId":"r","step":{"kind":"device-code","verificationUrl":"https://example.test/device","userCode":"ABCD-1234","expiresAt":5,"pollAfterMs":1000}}',
  },
  {
    name: "a page with the code in it",
    reply: { status: "waiting", requestId: "r", step: { ...step, maybeVerificationUrlComplete: Option.some("https://example.test/device?code=1") } },
    json: '{"status":"waiting","requestId":"r","step":{"kind":"device-code","verificationUrl":"https://example.test/device","verificationUrlComplete":"https://example.test/device?code=1","userCode":"ABCD-1234","expiresAt":5,"pollAfterMs":1000}}',
  },
  {
    name: "a redirect",
    reply: {
      status: "waiting",
      requestId: "r",
      step: { kind: "oauth-pkce", authorizationUrl: "https://example.test/authorize", expiresAt: 5, pollAfterMs: 1000 },
    },
    json: '{"status":"waiting","requestId":"r","step":{"kind":"oauth-pkce","authorizationUrl":"https://example.test/authorize","expiresAt":5,"pollAfterMs":1000}}',
  },
  {
    name: "a finished sign-in",
    reply: { status: "completed", step: { kind: "done", connectionId: "c" } },
    json: '{"status":"completed","step":{"kind":"done","connectionId":"c"}}',
  },
  { name: "a refusal", reply: { status: "refused", reason: "no" }, json: '{"status":"refused","reason":"no"}' },
];

test.each(replies)("a sign-in's reply holds $name in the fields an app already reads", ({ reply, json }) => {
  // An app reads fields by name, whatever their order.
  expect(JSON.parse(Schema.encodeSync(Reply)(reply))).toEqual(JSON.parse(json));
  expect(Schema.encodeSync(Reply)(reply)).not.toContain("null");
  expect(Schema.decodeUnknownSync(Reply)(json)).toEqual(reply);
});
