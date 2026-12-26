import { Option, Record } from "effect";
import { type DeviceSignInAttempt, DeviceVerification, defineDeviceSignIn } from "../../src/index";

const EXPIRES_AFTER_MS = 600_000;

/** What `approve` answers for each device code, one for each way a sign-in can go. */
const attempts: Readonly<Record<string, DeviceSignInAttempt>> = {
  connected: {
    status: "connected",
    account: "Sample",
    maybeConnectionId: Option.some("connection-1"),
    maybePreviousNotEnded: Option.some("the old one is still valid"),
  },
  bare: { status: "connected", account: "Sample", maybeConnectionId: Option.none(), maybePreviousNotEnded: Option.none() },
  denied: { status: "denied", reason: "the person said no" },
  expired: { status: "expired" },
  refused: { status: "refused", reason: "the account may not" },
  retry: { status: "retry", extraMs: 5000 },
};

/** A device sign-in whose code and page are chosen by the inputs a sign-in is started with. */
export const wireDevice = defineDeviceSignIn({
  system: "sample",
  name: "Sample",
  verification: DeviceVerification.Origins({ origins: ["https://example.test"], maybeDefaultUrl: Option.none() }),
  maybeSealingKey: () => Option.fromUndefinedOr(process.env["CONNECTION_KEY"]),
  begin: async ({ inputs, requested }) => {
    const { begin, code } = { begin: "", code: "", ...inputs };
    if (begin === "refused") return { status: "refused", reason: `no ${requested.length}` };
    if (begin === "failed") return { status: "failed" };
    return {
      status: "granted",
      grant: {
        userCode: "ABCD-1234",
        deviceCode: code,
        expiresAt: Date.now() + EXPIRES_AFTER_MS,
        intervalMs: 1000,
        maybeVerificationUrl: Option.some("https://example.test/device"),
        maybeVerificationUrlComplete: begin === "complete" ? Option.some("https://example.test/device?code=ABCD-1234") : Option.none(),
      },
    };
  },
  approve: async (_ctx, { deviceCode }) => Option.getOrThrow(Record.get(attempts, deviceCode)),
});
