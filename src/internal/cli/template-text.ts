import { readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * The text of a file of the sample connector. abstract.ts imports this as a Bun macro, so it runs while the CLI is compiled and
 * the text is in the binary, which has no source files beside it to read.
 */
export const templateText = (path: string): string => readFileSync(join(import.meta.dir, "../../template", path), "utf8");
