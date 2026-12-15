import { connector } from "./connector";

export const { connect, request, offers, store, status, ofOrganization, forOrganization, types, disconnect, forget, allow, issue, authorized, sealedOf, exportSealed, importSealed, beginRefresh, reseal, releaseRefresh } = connector.connection;

export const connectShared: typeof connector.connection.connectShared = connector.connection.connectShared;
export const reconnect: typeof connector.connection.reconnect = connector.connection.reconnect;
