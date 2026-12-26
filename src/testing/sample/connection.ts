import { connector } from "./connector";

export const {
  connect,
  request,
  offers,
  store,
  status,
  ofOrganization,
  forOrganization,
  types,
  schema,
  disconnect,
  forget,
  allow,
  issue,
  authorized,
  sealedOf,
  exportSealed,
  importSealed,
  beginRefresh,
  reseal,
  releaseRefresh,
  expireSignIn,
  completeSetupStep,
  recordSetupStep,
  configurePasskeySigner,
  passkeySignerOf,
} = connector.connection;

export const connectShared: typeof connector.connection.connectShared = connector.connection.connectShared;
