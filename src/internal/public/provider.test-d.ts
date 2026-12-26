import type { FunctionReference } from "convex/server";
import type { Infer, ObjectType, VNull, VObject, VString, v } from "convex/values";
import type { ComponentApi as TemplateComponentApi } from "../../template/src/component/_generated/component";
import type { sampleHost } from "../../testing/sample/system";
import type { ConnectorComponentApi, ConnectorConnectionApi, ResourceTypeApi } from "../../index";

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
