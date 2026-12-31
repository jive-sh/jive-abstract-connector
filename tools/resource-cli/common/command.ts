import { makeCicdCommandFactory } from "jive-abstract-library";
import { layerLive } from "./layer";

export function makeResourceCicdCommandFactory(abstraction: string) {
  return makeCicdCommandFactory(layerLive, { abstraction });
}
