import { connector } from "./connector";

export const { connect, store, status, ofOrganization, forOrganization, types, disconnect, forget, allow, issue, authorized, sealedOf, beginRefresh, reseal, releaseRefresh } = connector.connection;

export const connectShared: typeof connector.connection.connectShared = connector.connection.connectShared;
