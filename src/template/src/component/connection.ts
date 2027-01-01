import { connector } from "./connector";

export const {
  status,
  forOrganization,
  types,
  schema,
  options,
  setupSteps,
  forget,
  clearGrants,
  issue,
  exportSealed,
  beginRefresh,
  reseal,
  releaseRefresh,
  expireSignIn,
  recordSetupStep,
  configurePasskeySigner,
  passkeySignerOf,
} = connector.connection;
export const completeSetupStep: typeof connector.connection.completeSetupStep = connector.connection.completeSetupStep;
export const startSetupStep: typeof connector.connection.startSetupStep = connector.connection.startSetupStep;
export const pollSetupStep: typeof connector.connection.pollSetupStep = connector.connection.pollSetupStep;
export const connect: typeof connector.connection.connect = connector.connection.connect;
export const request: typeof connector.connection.request = connector.connection.request;
export const importSealed: typeof connector.connection.importSealed = connector.connection.importSealed;
export const store: typeof connector.connection.store = connector.connection.store;
export const ofOrganization: typeof connector.connection.ofOrganization = connector.connection.ofOrganization;
export const disconnect: typeof connector.connection.disconnect = connector.connection.disconnect;
export const sealedOf: typeof connector.connection.sealedOf = connector.connection.sealedOf;
export const enableResources: typeof connector.connection.enableResources = connector.connection.enableResources;
export const inspectForEnable: typeof connector.connection.inspectForEnable = connector.connection.inspectForEnable;
export const applyEnabledResources: typeof connector.connection.applyEnabledResources = connector.connection.applyEnabledResources;
