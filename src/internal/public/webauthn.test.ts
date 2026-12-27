import { describe, expect, test } from "bun:test";
import { createHash, generateKeyPairSync, sign, verify } from "node:crypto";
import { Effect, Option } from "effect";
import { Base64Url } from "effect/encoding";
import { authenticatorDataFor, clientDataJSONOf, rawEcdsaToDer } from "./webauthn";

/** The bytes of a WebAuthn assertion, checked against the specification's layouts and against OpenSSL, which parses DER itself. */

/** 32 bytes: `head`, then `fill` to the end. */
const scalar = (head: ReadonlyArray<number>, fill: number): Array<number> => [...head, ...Array.from({ length: 32 - head.length }, () => fill)];

describe("a raw P-256 signature in DER", () => {
  test.each([
    {
      name: "two scalars with neither a high bit nor a leading zero",
      r: scalar([0x11], 0x22),
      s: scalar([0x33], 0x44),
      der: [0x30, 0x44, 0x02, 0x20, ...scalar([0x11], 0x22), 0x02, 0x20, ...scalar([0x33], 0x44)],
    },
    {
      name: "a scalar whose high bit is set, after a zero",
      r: scalar([0x80], 0x01),
      s: scalar([0xff], 0x02),
      der: [0x30, 0x46, 0x02, 0x21, 0x00, ...scalar([0x80], 0x01), 0x02, 0x21, 0x00, ...scalar([0xff], 0x02)],
    },
    {
      name: "a scalar with leading zeros, trimmed",
      r: scalar([0x00, 0x00, 0x7f], 0x05),
      s: scalar([0x01], 0x06),
      der: [0x30, 0x42, 0x02, 0x1e, ...scalar([0x7f], 0x05).slice(0, 30), 0x02, 0x20, ...scalar([0x01], 0x06)],
    },
    {
      name: "a scalar trimmed down to a high bit, which takes its zero back",
      r: scalar([0x00, 0x00, 0x90], 0x07),
      s: scalar([0x02], 0x08),
      der: [0x30, 0x43, 0x02, 0x1f, 0x00, ...scalar([0x90], 0x07).slice(0, 30), 0x02, 0x20, ...scalar([0x02], 0x08)],
    },
    {
      name: "a zero scalar, as one zero byte",
      r: scalar([], 0x00),
      s: scalar([0x7f], 0x7f),
      der: [0x30, 0x25, 0x02, 0x01, 0x00, 0x02, 0x20, ...scalar([0x7f], 0x7f)],
    },
  ])("is the SEQUENCE of two INTEGERs for $name", ({ r, s, der }) => {
    expect(rawEcdsaToDer(Uint8Array.from([...r, ...s]))).toEqual(Option.some(Uint8Array.from(der)));
  });

  test.each([{ length: 0 }, { length: 32 }, { length: 63 }, { length: 65 }, { length: 72 }])("is none for $length bytes", ({ length }) => {
    expect(rawEcdsaToDer(new Uint8Array(length))).toEqual(Option.none());
  });

  test("is what OpenSSL verifies, for each of many signatures of real keys", () => {
    const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
    for (let index = 0; index < 200; index += 1) {
      const message = Uint8Array.from([index, index >> 8]);
      const raw = sign("sha256", message, { key: privateKey, dsaEncoding: "ieee-p1363" });
      const der = Option.getOrThrow(rawEcdsaToDer(raw));
      expect(verify("sha256", message, { key: publicKey, dsaEncoding: "der" }, der)).toBe(true);
    }
  });
});

describe("the client data", () => {
  test("is WebAuthn's get, for the exact challenge and origin, in its serialization order", () => {
    const challenge = Uint8Array.from([0xfb, 0xff, 0x00, 0x3e, 0x01]);
    const json = new TextDecoder().decode(clientDataJSONOf({ challenge, origin: "https://www.sample.test" }));
    expect(json).toBe(`{"type":"webauthn.get","challenge":"${Base64Url.encode(challenge)}","origin":"https://www.sample.test","crossOrigin":false}`);
    expect(Base64Url.encode(challenge)).toBe("-_8APgE");
  });
});

describe("the authenticator data", () => {
  test("is the SHA-256 of the relying party id, the user-present and user-verified flags, and a zero counter", async () => {
    const data = await Effect.runPromise(authenticatorDataFor("www.sample.test"));
    expect(data).toHaveLength(37);
    expect([...data.subarray(0, 32)]).toEqual([...createHash("sha256").update("www.sample.test").digest()]);
    expect([...data.subarray(32)]).toEqual([0x05, 0, 0, 0, 0]);
  });
});
