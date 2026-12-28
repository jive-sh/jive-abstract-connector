import { Array as Arr, Option } from "effect";

/**
 * The site an organization's passkey signs for, named by its WebAuthn relying party id (`rpId`, a host name such as
 * "www.npmjs.com"). A page a connector links a person to, and an origin it has the passkey sign for, are checked here to be
 * at that site over https, so neither can lead to another host.
 */

/** Unicode's control characters: C0, delete and C1. */
const CONTROL_CHARACTER = /\p{Cc}/u;

const urlOf = Option.liftThrowable((text: string) => new URL(text));

/** `https://<host>`, or none when `host` is anything but a host name as a URL writes it: lowercase, with no port, path or user. */
const siteOf = (host: string): Option.Option<URL> => Option.filter(urlOf(`https://${host}`), (site) => site.host === host && site.hostname === host);

/**
 * The https URL of the page at `host`'s site whose path is `pathSegments`, each written as `encodeURIComponent` writes it,
 * or none when that is no page of the site: `host` isn't a host name, or a segment is empty, holds a control character, or
 * is one a URL resolves away ("." or "..").
 */
export const sitePageUrl = (input: { readonly host: string; readonly pathSegments: ReadonlyArray<string> }): Option.Option<string> => {
  const maybeEncoded = Option.all(
    input.pathSegments.map((segment) =>
      segment === "" || CONTROL_CHARACTER.test(segment) ? Option.none() : Option.liftThrowable(encodeURIComponent)(segment),
    ),
  );
  return Option.flatMap(Option.all({ site: siteOf(input.host), encoded: maybeEncoded }), ({ site, encoded }) => {
    const pathname = `/${Arr.join(encoded, "/")}`;
    const page = new URL(pathname, site);
    const isPage = page.origin === site.origin && page.pathname === pathname && page.search === "" && page.hash === "";
    return isPage ? Option.some(page.href) : Option.none();
  });
};

/**
 * The https URL of the page at `rpId`'s site whose path is `pathSegments`, each written as `encodeURIComponent` writes it,
 * or none when that is no page of the site: `rpId` isn't a host name, or a segment is empty, holds a control character, or
 * is one a URL resolves away ("." or "..").
 */
export const passkeySiteUrl = (input: { readonly rpId: string; readonly pathSegments: ReadonlyArray<string> }): Option.Option<string> =>
  sitePageUrl({ host: input.rpId, pathSegments: input.pathSegments });

/**
 * Whether `origin` is exactly an https origin, as a URL serializes it, at `rpId`'s site or a subdomain of it: the origins
 * WebAuthn lets sign for that relying party (https://www.w3.org/TR/webauthn-3/#rp-id).
 */
export const isPasskeySiteOrigin = (input: { readonly rpId: string; readonly origin: string }): boolean =>
  Option.isSome(siteOf(input.rpId)) &&
  Option.exists(
    urlOf(input.origin),
    (url) => url.protocol === "https:" && url.origin === input.origin && (url.hostname === input.rpId || url.hostname.endsWith(`.${input.rpId}`)),
  );
