import { connector } from "./connector";

export const { request, offers, status, forOrganization, types, forget, allow, issue, sealedOf, exportSealed, importSealed, beginRefresh, reseal, releaseRefresh } = connector.connection;
export const connect: typeof connector.connection.connect = connector.connection.connect;
export const store: typeof connector.connection.store = connector.connection.store;
export const ofOrganization: typeof connector.connection.ofOrganization = connector.connection.ofOrganization;
export const disconnect: typeof connector.connection.disconnect = connector.connection.disconnect;
export const authorized: typeof connector.connection.authorized = connector.connection.authorized;
