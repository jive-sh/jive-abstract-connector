import { connector } from "./connector";

export const { create, get, list, update, remove, resolve, archiveLink, previewImport } = connector.resourceType("repository");
