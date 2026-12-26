import { defineConnector } from "../../index";
import { sampleHost, sampleSystem } from "./system";

export const connector = defineConnector({ providers: [sampleHost], system: sampleSystem, requireAccountActivation: () => false });
