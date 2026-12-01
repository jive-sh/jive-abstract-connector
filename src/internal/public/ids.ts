/**
 * Ids of an outside system's resources. An id is parsed into the parts it is made of or refused, and the grant, the
 * reach and the system's own call all come from the same parsed parts, so what is checked is what is acted on.
 */

/** A parsed id: its one spelling, the part of a connection's reach it is in, and its parts as they were written. */
export interface ParsedId<Part extends string = string> {
  /** What grants are stored and compared by. */
  readonly id: string;
  readonly reach: string;
  readonly parts: Readonly<Record<Part, string>>;
}

/** How one kind of id is written. `null` is a refusal: the text is no name the system allows. */
export interface IdFormat<Part extends string = string> {
  parse(text: string): ParsedId<Part> | null;
  ofParts(parts: Readonly<Record<Part, string>>): ParsedId<Part> | null;
}

/**
 * What no id of any type may hold, whatever its format allows: the gate checks it again after every parse, since ids end
 * up in URLs. `*` is a grant on every resource and never an id.
 */
export const isSafeId = ({ id, reach, parts }: ParsedId): boolean => {
  const safeText = (text: string): boolean => text !== "" && text !== "*" && !/[\\%*?#\s\p{Cc}\p{Cf}]/u.test(text);
  const safeSegments = (text: string): boolean => text.split("/").every((segment) => segment !== "" && segment !== "." && segment !== "..");
  return safeText(id) && safeSegments(id) && safeText(reach) && safeSegments(reach) && Object.values(parts).every((part) => safeText(part) && !part.includes("/"));
};

/** Ids of a fixed number of "/"-separated parts, each matching its own pattern: "acme/site". */
export const segmentedId = <const Part extends string>(format: {
  /** In order, each with the names the system allows: anchored, and never matching "/". */
  readonly parts: ReadonlyArray<{ readonly name: Part; readonly allowed: RegExp }>;
  /** Whether the system takes two spellings that differ only in case for one name. */
  readonly ignoresCase: boolean;
  /** The part a connection's reach names. */
  readonly reach: Part;
}): IdFormat<Part> => {
  const ofParts = (parts: Readonly<Record<Part, string>>): ParsedId<Part> | null => {
    const texts = format.parts.map(({ name }) => parts[name]);
    if (!format.parts.every(({ allowed }, index) => allowed.test(texts[index]!))) return null;
    const written = texts.join("/");
    const parsed = { id: format.ignoresCase ? written.toLowerCase() : written, reach: parts[format.reach].toLowerCase(), parts };
    return isSafeId(parsed) ? parsed : null;
  };
  return {
    ofParts,
    parse: (text) => {
      const texts = text.split("/");
      if (texts.length !== format.parts.length) return null;
      return ofParts(Object.fromEntries(format.parts.map(({ name }, index) => [name, texts[index]!])) as Record<Part, string>);
    },
  };
};
