import { Option, Predicate, Result } from "effect";

/**
 * A connection's credential at rest: AES-256-GCM with a fresh 12-byte nonce per message, stored as
 * `<nonce>.<ciphertext>` base64url beside the version of the key that sealed it, so the key can rotate. The key is
 * `CONNECTION_KEY` (`<version>:<base64 of 32 bytes>`), which the installing app passes to the component. Web Crypto
 * only, which Convex's default runtime has. Nothing here logs or returns what it seals except to the caller of `openCredential`.
 */

export interface SealedCredential {
  readonly sealed: string;
  readonly keyVersion: number;
}

export type SealingFailure = "keyUnusable" | "keyVersionDiffers" | "unreadable";

const NONCE_BYTES = 12;

const toBase64Url = (bytes: Uint8Array): string =>
  btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");

const fromBase64Url = (text: string): Uint8Array<ArrayBuffer> => {
  const base64 = text.replace(/-/g, "+").replace(/_/g, "/");
  return Uint8Array.from(atob(base64 + "=".repeat((4 - (base64.length % 4)) % 4)), (character) => character.charCodeAt(0));
};

/** Parses `<version>:<base64 32-byte key>`, or says it is unset or malformed, so nothing seals under a bad key. */
function parsedKey(
  maybeConnectionKey: Option.Option<string>,
): Result.Result<{ readonly version: number; readonly key: Uint8Array<ArrayBuffer> }, "keyUnusable"> {
  if (Option.isNone(maybeConnectionKey)) return Result.fail("keyUnusable");
  const { value } = maybeConnectionKey;
  const separator = value.indexOf(":");
  if (separator <= 0) return Result.fail("keyUnusable");
  const version = Number(value.slice(0, separator));
  try {
    const key = Uint8Array.from(atob(value.slice(separator + 1)), (character) => character.charCodeAt(0));
    return Number.isInteger(version) && version >= 1 && key.byteLength === 32 ? Result.succeed({ version, key }) : Result.fail("keyUnusable");
  } catch {
    return Result.fail("keyUnusable");
  }
}

const importKey = (key: Uint8Array<ArrayBuffer>, usage: "encrypt" | "decrypt"): Promise<CryptoKey> =>
  crypto.subtle.importKey("raw", key, { name: "AES-GCM" }, false, [usage]);

/** Seals under the component's `CONNECTION_KEY`, bound to `binding` (moved to another row, it doesn't open), or says the key is unusable: nothing is stored in the clear. */
export async function sealCredential(
  maybeConnectionKey: Option.Option<string>,
  plaintext: string,
  binding: string,
): Promise<SealedCredential | SealingFailure> {
  const parsed = parsedKey(maybeConnectionKey);
  if (Result.isFailure(parsed)) return parsed.failure;
  const key = parsed.success;
  const nonce = crypto.getRandomValues(new Uint8Array(NONCE_BYTES));
  const ciphertext = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv: nonce, additionalData: new TextEncoder().encode(binding) },
    await importKey(key.key, "encrypt"),
    new TextEncoder().encode(plaintext),
  );
  return { sealed: `${toBase64Url(nonce)}.${toBase64Url(new Uint8Array(ciphertext))}`, keyVersion: key.version };
}

export async function openCredential(
  maybeConnectionKey: Option.Option<string>,
  value: SealedCredential,
  binding: string,
): Promise<{ readonly plaintext: string } | SealingFailure> {
  const parsed = parsedKey(maybeConnectionKey);
  if (Result.isFailure(parsed)) return parsed.failure;
  const key = parsed.success;
  if (key.version !== value.keyVersion) return "keyVersionDiffers";
  const parts = value.sealed.split(".");
  if (!Predicate.isTupleOf(parts, 2)) return "unreadable";
  const [nonce, ciphertext] = parts;
  try {
    const plaintext = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: fromBase64Url(nonce), additionalData: new TextEncoder().encode(binding) },
      await importKey(key.key, "decrypt"),
      fromBase64Url(ciphertext),
    );
    return { plaintext: new TextDecoder().decode(plaintext) };
  } catch {
    return "unreadable";
  }
}
