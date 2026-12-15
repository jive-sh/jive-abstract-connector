import { connector } from "./connector";

export const { create, get, list, update, remove, archiveLink, previewImport } = connector.resourceType("repository");
