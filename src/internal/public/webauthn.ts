import { Array as Arr, Effect, Option } from "effect";
import { Base64Url } from "effect/encoding";

/**
 * The bytes of a WebAuthn assertion (https://www.w3.org/TR/webauthn-3/#sctn-op-get-assertion) that no authenticator
 * here makes: the organization's server holds the key and signs what the connector hands it (passkeys.ts).
 */

/** Flags of the authenticator data: the user was present (UP) and verified (UV). */
const USER_PRESENT = 0x01;
const USER_VERIFIED = 0x04;
/** The organization's server keeps no signature counter, which WebAuthn writes as zero. */
const SIGNATURE_COUNTER = [0, 0, 0, 0];

const P256_SCALAR_BYTES = 32;
const DER_SEQUENCE = 0x30;
const DER_INTEGER = 0x02;

const textBytes = (text: string): Uint8Array<ArrayBuffer> => new TextEncoder().encode(text);

export const concatBytes = (parts: ReadonlyArray<Uint8Array>): Uint8Array<ArrayBuffer> => Uint8Array.from(parts.flatMap((part) => [...part]));

/** WebCrypto's digest of one copy of `bytes`, which never fails for SHA-256. */
export const sha256 = (bytes: Uint8Array): Effect.Effect<Uint8Array<ArrayBuffer>> =>
  Effect.map(
    Effect.promise(() => crypto.subtle.digest("SHA-256", Uint8Array.from(bytes))),
    (digest) => new Uint8Array(digest),
  );

/** The client data a browser at `origin` signs for `challenge`, in the order WebAuthn serializes it. */
export const clientDataJSONOf = (input: { readonly challenge: Uint8Array; readonly origin: string }): Uint8Array<ArrayBuffer> =>
  textBytes(JSON.stringify({ type: "webauthn.get", challenge: Base64Url.encode(input.challenge), origin: input.origin, crossOrigin: false }));

/** `sha256(rpId) || flags || signature counter`: the 37 bytes of authenticator data with no attested credential or extensions. */
export const authenticatorDataFor = (rpId: string): Effect.Effect<Uint8Array<ArrayBuffer>> =>
  Effect.map(sha256(textBytes(rpId)), (rpIdHash) => concatBytes([rpIdHash, Uint8Array.from([USER_PRESENT | USER_VERIFIED, ...SIGNATURE_COUNTER])]));

/** One scalar as a DER INTEGER: its shortest unsigned form, with a zero in front where its high bit would read as negative. */
const derInteger = (scalar: Uint8Array): ReadonlyArray<number> => {
  const firstSet = scalar.findIndex((byte) => byte !== 0);
  const shortest = firstSet === -1 ? [0] : [...scalar.subarray(firstSet)];
  const content = Option.exists(Arr.head(shortest), (first) => first >= 0x80) ? [0, ...shortest] : shortest;
  return [DER_INTEGER, content.length, ...content];
};

/**
 * A raw P-256 ECDSA signature (`r || s`, 64 bytes, as WebCrypto signs) as the ASN.1 DER `SEQUENCE { INTEGER r, INTEGER s }`
 * WebAuthn sends for ES256 (https://www.w3.org/TR/webauthn-3/#sctn-signature-attestation-types), or none when it isn't 64 bytes.
 */
export const rawEcdsaToDer = (raw: Uint8Array): Option.Option<Uint8Array<ArrayBuffer>> => {
  if (raw.byteLength !== 2 * P256_SCALAR_BYTES) return Option.none();
  const integers = [...derInteger(raw.subarray(0, P256_SCALAR_BYTES)), ...derInteger(raw.subarray(P256_SCALAR_BYTES))];
  return Option.some(Uint8Array.from([DER_SEQUENCE, integers.length, ...integers]));
};
