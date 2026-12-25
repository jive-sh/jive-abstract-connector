/**
 * What a connector and a provider abstract are written against: the provider declaration and its contract types, the
 * shared Convex functions, sealing and the connect types. Safe to bundle into a Convex component: no CLI here; the CLI
 * parts are the `tools` folder the package ships beside this.
 */
export type { Connect, ConnectFailed, ConnectHost, ConnectPage, Credential } from "./internal/public/connect";
export {
  CONNECTOR_OAUTH_CALLBACK_PATH,
  type ConnectorConnectDeclaration,
  type ConnectorDeclaration,
  type ConnectorIdentity,
  type ConnectorInput,
  type ConnectorSignInResult,
  type ConnectorSignInStep,
  type ConnectorSignInSteps,
  type InteractiveSignInKind,
} from "./internal/public/declaration";
export {
  defineProvider,
  defineResourceType,
  resourceTypeNamed,
  type ConnectionApi,
  type ConnectorComponentApi,
  type OperationArgs,
  type OperationDefinition,
  type ProviderComponentApi,
  type ProviderDefinition,
  type ResourceTypeApi,
  type ResourceTypeDefinition,
  type ResourceTypeRef,
} from "./internal/public/provider";
export { isSafeId, segmentedId, type IdFormat, type ParsedId } from "./internal/public/ids";
export { caller, connected, connection, ensuredOf, grant, issued, job, listedOf, missing, passkeyApproval, personNeeded, refused, unavailable } from "./internal/public/validators";
export { defineConnector } from "./internal/public/connector";
export { connectionTables } from "./internal/public/tables";
export type { ConnectorSystem, SystemCall, SystemCredential, SystemCtx, SystemEnsured, SystemFailure, SystemRequest, SystemResource, TypesOf } from "./internal/public/system";
export { open, seal, type SealedCredential, type SealingFailure } from "./internal/public/sealing";
export { defineDeviceSignIn, deviceSignInTable, type DeviceCodeGrant, type DeviceSignInAttempt, type DeviceSignInOptions } from "./internal/public/device-sign-in";
export {
  ACCESSIBLE_CONTROL_ROLES,
  AccessibleControlRoleSchema,
  ExtensionPageFlowSchema,
  ExtensionPageFlowStepSchema,
  FORBIDDEN_CLICK_TERMS,
  LabelMatcherSchema,
  LabelMatchModeSchema,
  SAFE_TEMPLATE_VARIABLES,
  WaitForConditionSchema,
  accessibleControlRole,
  extensionPageFlow,
  extensionPageFlowStep,
  isForbiddenClickLabel,
  isValidRpIdForOrigins,
  labelMatcher,
  labelMatchMode,
  renderFlowTemplate,
  validateExtensionPageFlow,
  validateExtensionPageFlows,
  waitForCondition,
  type AccessibleControlRole,
  type ClickStep,
  type DoneStep,
  type ExtensionPageFlow,
  type ExtensionPageFlowStep,
  type FillStep,
  type ForbiddenClickTerm,
  type GuideHighlight,
  type GuideStep,
  type LabelMatcher,
  type LabelMatchMode,
  type OpenStep,
  type SafeTemplateVariable,
  type SecurityKeyCeremony,
  type SecurityKeyCeremonyKind,
  type SecurityKeyStep,
  type SelectStep,
  type WaitForCondition,
  type WaitForStep,
} from "./internal/public/extension-page-flow";
