import { connector } from "./connector";

export const {
  connect,
  request,
  store,
  status,
  ofOrganization,
  forOrganization,
  types,
  schema,
  options,
  setupSteps,
  disconnect,
  forget,
  clearGrants,
  issue,
  sealedOf,
  exportSealed,
  importSealed,
  beginRefresh,
  reseal,
  releaseRefresh,
  expireSignIn,
  completeSetupStep,
  startSetupStep,
  pollSetupStep,
  recordSetupStep,
  configurePasskeySigner,
  passkeySignerOf,
} = connector.connection;

export const connectShared: typeof connector.connection.connectShared = connector.connection.connectShared;
