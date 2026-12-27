import { describe, expect, test } from "bun:test";
import { Option } from "effect";
import { isPasskeySiteOrigin, passkeySiteUrl } from "./passkey-site";

/** A link or origin a connector gives for the organization's passkey is at the passkey's own site, over https, or it is none. */

const NPM = "www.npmjs.com";

describe("a page at the passkey's site", () => {
  test.each([
    { name: "npm's two-factor settings", rpId: NPM, pathSegments: ["settings", "alex-1", "tfa"], url: "https://www.npmjs.com/settings/alex-1/tfa" },
    { name: "the site's root", rpId: NPM, pathSegments: [], url: "https://www.npmjs.com/" },
    { name: "a segment holding a slash", rpId: NPM, pathSegments: ["settings", "a/b", "tfa"], url: "https://www.npmjs.com/settings/a%2Fb/tfa" },
    { name: "a segment holding a query", rpId: NPM, pathSegments: ["settings", "?admin=1"], url: "https://www.npmjs.com/settings/%3Fadmin%3D1" },
    { name: "a segment holding a fragment", rpId: NPM, pathSegments: ["settings", "#top"], url: "https://www.npmjs.com/settings/%23top" },
    { name: "a segment holding a user part", rpId: NPM, pathSegments: ["@evil.com"], url: "https://www.npmjs.com/%40evil.com" },
    { name: "a segment holding a backslash", rpId: NPM, pathSegments: ["\\evil.com"], url: "https://www.npmjs.com/%5Cevil.com" },
    { name: "a segment that is already encoded", rpId: NPM, pathSegments: ["%2e%2e"], url: "https://www.npmjs.com/%252e%252e" },
    { name: "a segment that isn't ASCII", rpId: NPM, pathSegments: ["über"], url: "https://www.npmjs.com/%C3%BCber" },
    { name: "an address as the site", rpId: "127.0.0.1", pathSegments: ["keys"], url: "https://127.0.0.1/keys" },
  ])("is the https URL for $name, each segment encoded", ({ rpId, pathSegments, url }) => {
    expect(passkeySiteUrl({ rpId, pathSegments })).toEqual(Option.some(url));
  });

  test.each([
    { name: "a site that names its scheme", rpId: "http://www.npmjs.com" },
    { name: "a site that names a path", rpId: "www.npmjs.com/settings" },
    { name: "a site that names a user", rpId: "user@www.npmjs.com" },
    { name: "a site that hides another host behind a user part", rpId: "www.npmjs.com@evil.com" },
    { name: "a site with its default port", rpId: "www.npmjs.com:443" },
    { name: "a site with another port", rpId: "www.npmjs.com:8443" },
    { name: "a site with a query", rpId: "www.npmjs.com?x=1" },
    { name: "a site with a fragment", rpId: "www.npmjs.com#x" },
    { name: "a site in capitals", rpId: "WWW.NPMJS.COM" },
    { name: "a site with spaces around it", rpId: " www.npmjs.com " },
    { name: "a site with a line break in it", rpId: "www.npm\njs.com" },
    { name: "a site written encoded", rpId: "www.np%6djs.com" },
    { name: "no site", rpId: "" },
  ])("is none for $name", ({ rpId }) => {
    expect(passkeySiteUrl({ rpId, pathSegments: ["settings"] })).toEqual(Option.none());
  });

  test.each([
    { name: "another host, as a protocol-relative path", pathSegments: ["", "evil.com"] },
    { name: "an empty segment", pathSegments: ["settings", "", "tfa"] },
    { name: "a trailing empty segment", pathSegments: ["settings", ""] },
    { name: "the current folder", pathSegments: ["."] },
    { name: "the parent folder", pathSegments: [".."] },
    { name: "a parent folder that steps out of the account's page", pathSegments: ["settings", "..", "tfa"] },
    { name: "a line break", pathSegments: ["settings", "a\nb"] },
    { name: "a carriage return", pathSegments: ["a\rb"] },
    { name: "a tab", pathSegments: ["a\tb"] },
    { name: "a nul", pathSegments: ["a\u0000"] },
    { name: "delete", pathSegments: ["\u007f"] },
    { name: "a C1 control", pathSegments: ["a\u0085b"] },
    { name: "a lone surrogate, which no URL can hold", pathSegments: ["\ud800"] },
  ])("is none for a path with $name", ({ pathSegments }) => {
    expect(passkeySiteUrl({ rpId: NPM, pathSegments })).toEqual(Option.none());
  });
});

describe("an origin that signs for the passkey's site", () => {
  test.each([
    { name: "the site itself", origin: "https://www.npmjs.com", rpId: NPM },
    { name: "a subdomain of the site", origin: "https://login.npmjs.com", rpId: "npmjs.com" },
    { name: "the site on another port", origin: "https://www.npmjs.com:8443", rpId: NPM },
  ])("is $name", ({ origin, rpId }) => {
    expect(isPasskeySiteOrigin({ rpId, origin })).toBe(true);
  });

  test.each([
    { name: "plain http", origin: "http://www.npmjs.com", rpId: NPM },
    { name: "another host", origin: "https://evil.com", rpId: NPM },
    { name: "a host that ends in the site's name without a dot", origin: "https://evilwww.npmjs.com", rpId: NPM },
    { name: "a host that starts with the site's name", origin: "https://www.npmjs.com.evil.com", rpId: NPM },
    { name: "the site's parent domain", origin: "https://npmjs.com", rpId: NPM },
    { name: "a URL with a path", origin: "https://www.npmjs.com/", rpId: NPM },
    { name: "a URL with a user", origin: "https://user@www.npmjs.com", rpId: NPM },
    { name: "a URL that hides another host behind a user part", origin: "https://www.npmjs.com@evil.com", rpId: NPM },
    { name: "the default port written out", origin: "https://www.npmjs.com:443", rpId: NPM },
    { name: "capitals", origin: "https://WWW.npmjs.com", rpId: NPM },
    { name: "a protocol-relative origin", origin: "//www.npmjs.com", rpId: NPM },
    { name: "no URL", origin: "www.npmjs.com", rpId: NPM },
    { name: "the right origin for a site that isn't a host name", origin: "https://www.npmjs.com", rpId: "https://www.npmjs.com" },
  ])("is never $name", ({ origin, rpId }) => {
    expect(isPasskeySiteOrigin({ rpId, origin })).toBe(false);
  });
});
