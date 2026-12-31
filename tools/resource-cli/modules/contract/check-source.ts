import { Option } from "effect";

/**
 * The TypeScript file whose compilation is the contract check. A component name is fixed so both sides of the
 * comparison carry the same `Name` parameter. `Equal` is the exact-type comparison (each side assignable to
 * the other is too weak: an extra required argument would pass).
 */
export function contractCheckSource(input: {
  readonly componentApiType: string;
  readonly abstractPackageName: string;
  readonly componentApiImport: string;
  /** For a connector, what its `connector` is imported from: the contract is then checked for the providers it declares. */
  readonly maybeConnectorImport: Option.Option<string>;
}): string {
  const { componentApiType, maybeConnectorImport } = input;
  const providerArgument = Option.isSome(maybeConnectorImport) ? "typeof connector.providers, " : "";
  const contractType = `${componentApiType}<${providerArgument}"resource">`;
  return [
    `import type { ComponentApi } from ${JSON.stringify(input.componentApiImport)};`,
    `import type { ${componentApiType} } from ${JSON.stringify(input.abstractPackageName)};`,
    ...Option.match(maybeConnectorImport, {
      onNone: () => [],
      onSome: (connectorImport) => [`import type { connector } from ${JSON.stringify(connectorImport)};`],
    }),
    ``,
    `type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends (<T>() => T extends B ? 1 : 2) ? true : false;`,
    `type IsOptional<T, K extends keyof T> = Record<never, never> extends Pick<T, K> ? true : false;`,
    ``,
    `type Problems<Api, Contract> = {`,
    `  [Module in keyof Contract & string]: Module extends keyof Api`,
    `    ? {`,
    `        [Fn in keyof Contract[Module] & string]: Fn extends keyof Api[Module]`,
    `          ? Equal<Api[Module][Fn], Required<Contract[Module]>[Fn]> extends true`,
    `            ? never`,
    `            : \`\${Module}.\${Fn} does not have the contract's kind, arguments or return type\``,
    `          : IsOptional<Contract[Module], Fn> extends true`,
    `            ? never`,
    `            : \`\${Module}.\${Fn} is missing\``,
    `      }[keyof Contract[Module] & string]`,
    `    : \`the module \${Module} is missing\``,
    `}[keyof Contract & string];`,
    ``,
    `type Result = [Problems<ComponentApi<"resource">, ${contractType}>] extends [never]`,
    `  ? true`,
    `  : Problems<ComponentApi<"resource">, ${contractType}>;`,
    ``,
    `export const satisfiesContract: Result = true;`,
    ``,
  ].join("\n");
}
