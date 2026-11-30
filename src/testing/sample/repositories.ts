import { connector } from "./connector";

export const { create, get, list, update, remove, archiveLink } = connector.resourceType("repository");
