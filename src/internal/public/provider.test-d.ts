import type { FunctionReference } from "convex/server";
import type { Infer, ObjectType, VNull, VObject, VString, v } from "convex/values";
import type { Effect } from "effect";
import type { ComponentApi as TemplateComponentApi } from "../../template/src/component/_generated/component";
import type { sampleHost } from "../../testing/sample/system";
import type {
  ConnectorComponentApi,
  ConnectorConnectionApi,
  ResourceTypeApi,
  SETUP_DEFAULTS,
  SystemCall,
  SystemError,
  SystemPasskeyApproval,
  SystemResource,
  defineResourceType,
  ensuredOf,
  passkeyApproval,
  resourceRefOf,
} from "../../index";

type Repository = typeof sampleHost.resourceTypes.repository;
type Archive = Repository["operations"]["archiveLink"];
type WithArchive = Omit<Repository, "operations"> & {
  readonly operations: { readonly archiveLink: Omit<Archive, "args"> & { readonly args: { readonly ref: ReturnType<typeof v.string> } } };
};
type Expected = FunctionReference<
  "action",
  "internal",
  {
    caller: { holder: string; organization: string };
    connection: string;
    id: string;
    ref: string;
  },
  { status: "issued"; url: string } | { status: "refused"; reason: string },
  "resource"
>;
type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
type Check<T extends true> = T;
export type ArchiveLinkMatchesCodegen = Check<Equal<ResourceTypeApi<WithArchive, "resource">["archiveLink"], Expected>>;
/** What codegen writes for an argument a caller may leave out and for an answer of nothing, said with Convex's own types. */
type ParentArgs = ObjectType<{
  caller: VObject<{ holder: string; organization: string }, Record<string, VString>>;
  connection: VString;
  id: VString;
  spec: VObject<{ name: string }, Record<string, VString>>;
  source: VString<string, "optional">;
}>;
export type ParentOperationMatchesCodegen = Check<
  Equal<
    ResourceTypeApi<Repository, "resource">["previewImport"],
    FunctionReference<"action", "internal", ParentArgs, Infer<VNull> | { status: "refused"; reason: string }, "resource">
  >
>;

type TwoProviders = readonly [
  { kind: "git-host"; resourceTypes: Pick<typeof sampleHost.resourceTypes, "repository"> },
  { kind: "task-board"; resourceTypes: Pick<typeof sampleHost.resourceTypes, "issueTracker"> },
];
type Component = ConnectorComponentApi<TwoProviders, "resource">;
export type ConnectorChecksEveryProvider = Check<Equal<keyof Component, "connection" | "repositories" | "issueTrackers">>;
export type ConnectorChecksProviderFunctions = Check<Equal<Component["repositories"], ResourceTypeApi<Repository, "resource">>>;
/** The connection functions this abstract adds to the provider contract, each exactly as codegen writes it. */
type AddedConnectionFunctions = "schema" | "forOrganization" | "configurePasskeySigner" | "completeSetupStep";
export type TemplateMatchesConnectorConnectionApi = Check<
  Equal<
    { [Name in AddedConnectionFunctions]: Equal<TemplateComponentApi<"resource">["connection"][Name], ConnectorConnectionApi<"resource">[Name]> },
    { [Name in AddedConnectionFunctions]: true }
  >
>;
export type ConnectorContractHasTheConnectorsConnectionApi = Check<Equal<Component["connection"], ConnectorConnectionApi<"resource">>>;

/** A resource type declaring an optional `setup` contract with required and optional linked cross-resource arguments. */
type PackageResource = VObject<{ id: string; name: string }, { id: VString; name: VString }>;
type PackageWithSetup = ReturnType<
  typeof defineResourceType<
    VObject<{ scope: string; name: string }, { scope: VString; name: VString }>,
    PackageResource,
    VObject<Record<string, never>, Record<string, never>>,
    VObject<{ scope: string }, { scope: VString }>,
    "read" | "publish",
    Record<never, never>,
    "scope" | "name",
    "scope" | "name",
    "scope",
    "packages",
    typeof SETUP_DEFAULTS & {
      readonly requires: "publish";
      readonly resourceArguments: readonly [
        { readonly argument: "repository"; readonly provider: "git-host"; readonly resourceType: "repository"; readonly optional: false },
        { readonly argument: "site"; readonly provider: "static-site-host"; readonly resourceType: "site"; readonly optional: true },
      ];
      readonly args: { readonly workflowFile: VString<string, "optional"> };
      readonly returns: ReturnType<typeof ensuredOf<PackageResource>>;
    }
  >
>;

type PackageProvider = { readonly kind: "package-registry"; readonly resourceTypes: { readonly package: PackageWithSetup } };
type PackageComponent = ConnectorComponentApi<readonly [PackageProvider], "resource">;

type SetupOwnArgs = ObjectType<{
  repository: ReturnType<typeof resourceRefOf<"git-host", "repository">>;
  site: ReturnType<typeof v.optional<ReturnType<typeof resourceRefOf<"static-site-host", "site">>>>;
  workflowFile: VString<string, "optional">;
}>;
type ExpectedSetupArgs = ObjectType<{
  connection: VString;
  caller: VObject<{ holder: string; organization: string }, Record<string, VString>>;
  id: VString;
  repository: ReturnType<typeof resourceRefOf<"git-host", "repository">>;
  site: ReturnType<typeof v.optional<ReturnType<typeof resourceRefOf<"static-site-host", "site">>>>;
  workflowFile: VString<string, "optional">;
}>;
type ExpectedSetupReturns = Infer<ReturnType<typeof ensuredOf<PackageResource>>>;

export type SetupDeclaredRequiresMatchingComponentAction = Check<
  Equal<PackageComponent["packages"]["setup"], FunctionReference<"action", "internal", ExpectedSetupArgs, ExpectedSetupReturns, "resource">>
>;
export type SetupOmittedDoesNotRequireComponentAction = Check<Equal<"setup" extends keyof Component["repositories"] ? true : false, false>>;
export type SetupOmittedDoesNotRequireResourceTypeAction = Check<Equal<"setup" extends keyof ResourceTypeApi<Repository, "resource"> ? true : false, false>>;

type ExpectedSystemSetupReturns = Exclude<ExpectedSetupReturns, Infer<typeof passkeyApproval>> | SystemPasskeyApproval;

export type SetupDeclaredRequiresTypedSystemHandler = Check<
  Equal<
    SystemResource<PackageWithSetup, string>["setup"],
    (
      input: SystemCall<string> & { readonly id: string; readonly parts: Readonly<Record<string, string>> } & SetupOwnArgs,
    ) => Effect.Effect<ExpectedSystemSetupReturns, SystemError>
  >
>;
export type SetupOmittedDoesNotRequireSystemHandler = Check<Equal<"setup" extends keyof SystemResource<Repository, string> ? true : false, false>>;
