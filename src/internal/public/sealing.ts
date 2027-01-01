import { Option, Predicate, Result } from "effect";
import { Base64Url } from "effect/encoding";

/**
 * A connection's credential at rest: AES-256-GCM with a fresh 12-byte nonce per message, stored as
 * `<nonce>.<ciphertext>` base64url beside the version of the key that sealed it, so the key can rotate. The key is
 * `CONNECTION_KEY` (`<version>:<base64 of 32 bytes>`), which the installing app passes to the component. Web Crypto
 * only, which Convex's and Cloudflare Workers' runtimes both have. Nothing here logs or returns what it seals except
 * to the caller of `openCredential` or `openWithSubkey`.
 */

export interface SealedCredential {
  readonly sealed: string;
  readonly keyVersion: number;
}

export type SealingFailure = "keyUnusable" | "keyVersionDiffers" | "unreadable";

const NONCE_BYTES = 12;
const SUBKEY_LENGTH_BITS = 256;
const HKDF_SALT = new TextEncoder().encode("jive-abstract-connector:hkdf:v1");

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

const importAesKey = (key: Uint8Array<ArrayBuffer>, usage: "encrypt" | "decrypt"): Promise<CryptoKey> =>
  crypto.subtle.importKey("raw", key, { name: "AES-GCM" }, false, [usage]);

const isValidPurpose = (purpose: string): boolean => purpose.length > 0 && purpose.trim() === purpose;

/** Derives a domain-separated 256-bit AES-GCM subkey from `CONNECTION_KEY` using HKDF-SHA-256. */
async function deriveSubkey(masterKey: Uint8Array<ArrayBuffer>, purpose: string, usage: "encrypt" | "decrypt"): Promise<CryptoKey> {
  const baseKey = await crypto.subtle.importKey("raw", masterKey, { name: "HKDF" }, false, ["deriveKey"]);
  return await crypto.subtle.deriveKey(
    { name: "HKDF", hash: "SHA-256", salt: HKDF_SALT, info: new TextEncoder().encode(`jive-subkey:${purpose}`) },
    baseKey,
    { name: "AES-GCM", length: SUBKEY_LENGTH_BITS },
    false,
    [usage],
  );
}

async function sealWithCryptoKey(cryptoKey: CryptoKey, keyVersion: number, plaintext: string, aad: string): Promise<SealedCredential> {
  const nonce = crypto.getRandomValues(new Uint8Array(NONCE_BYTES));
  const ciphertext = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv: nonce, additionalData: new TextEncoder().encode(aad) },
    cryptoKey,
    new TextEncoder().encode(plaintext),
  );
  return { sealed: `${Base64Url.encode(nonce)}.${Base64Url.encode(new Uint8Array(ciphertext))}`, keyVersion };
}

async function openWithCryptoKey(cryptoKey: CryptoKey, sealed: string, aad: string): Promise<{ readonly plaintext: string } | "unreadable"> {
  const parts = sealed.split(".");
  if (!Predicate.isTupleOf(parts, 2)) return "unreadable";
  const [nonceText, ciphertextText] = parts;
  const nonceResult = Base64Url.decode(nonceText);
  const ciphertextResult = Base64Url.decode(ciphertextText);
  if (Result.isFailure(nonceResult) || Result.isFailure(ciphertextResult) || nonceResult.success.byteLength !== NONCE_BYTES) return "unreadable";
  try {
    const plaintext = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: Uint8Array.from(nonceResult.success), additionalData: new TextEncoder().encode(aad) },
      cryptoKey,
      Uint8Array.from(ciphertextResult.success),
    );
    return { plaintext: new TextDecoder().decode(plaintext) };
  } catch {
    return "unreadable";
  }
}

/** Seals under the component's `CONNECTION_KEY`, bound to `binding` (moved to another row, it doesn't open), or says the key is unusable: nothing is stored in the clear. */
export async function sealCredential(
  maybeConnectionKey: Option.Option<string>,
  plaintext: string,
  binding: string,
): Promise<SealedCredential | SealingFailure> {
  const parsed = parsedKey(maybeConnectionKey);
  if (Result.isFailure(parsed)) return parsed.failure;
  const key = parsed.success;
  return await sealWithCryptoKey(await importAesKey(key.key, "encrypt"), key.version, plaintext, binding);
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
  return await openWithCryptoKey(await importAesKey(key.key, "decrypt"), value.sealed, binding);
}

/**
 * Seals under a domain-separated HKDF-SHA-256 subkey derived from `CONNECTION_KEY` for `purpose` (such as
 * `"continuation-v1"`), bound to `aad`. Ciphertexts sealed under one purpose cannot be opened under another purpose or
 * with raw `openCredential`.
 */
export async function sealWithSubkey(
  maybeConnectionKey: Option.Option<string>,
  purpose: string,
  plaintext: string,
  aad: string,
): Promise<SealedCredential | SealingFailure> {
  if (!isValidPurpose(purpose)) return "keyUnusable";
  const parsed = parsedKey(maybeConnectionKey);
  if (Result.isFailure(parsed)) return parsed.failure;
  const key = parsed.success;
  return await sealWithCryptoKey(await deriveSubkey(key.key, purpose, "encrypt"), key.version, plaintext, aad);
}

/** Opens a ciphertext sealed by {@link sealWithSubkey} for the exact `purpose`, `keyVersion`, and `aad`. */
export async function openWithSubkey(
  maybeConnectionKey: Option.Option<string>,
  purpose: string,
  sealed: SealedCredential,
  aad: string,
): Promise<{ readonly plaintext: string } | SealingFailure> {
  if (!isValidPurpose(purpose)) return "keyUnusable";
  const parsed = parsedKey(maybeConnectionKey);
  if (Result.isFailure(parsed)) return parsed.failure;
  const key = parsed.success;
  if (key.version !== sealed.keyVersion) return "keyVersionDiffers";
  return await openWithCryptoKey(await deriveSubkey(key.key, purpose, "decrypt"), sealed.sealed, aad);
}
