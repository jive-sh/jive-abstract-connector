import { makeCicdCommandFactory, type CicdCommandFactory } from "jive-abstract-library";
import type { ResourceModules } from "../modules";
import { layerLive } from "./layer";

export function makeResourceCicdCommandFactory(abstraction: string): CicdCommandFactory<ResourceModules> {
  return makeCicdCommandFactory(layerLive, { abstraction });
}
