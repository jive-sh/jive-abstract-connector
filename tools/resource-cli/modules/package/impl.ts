import { Effect, FileSystem, pipe } from "effect";
import { implementing, type EffectGen } from "effective-modules";
import { loadPackageJson, packageRootDir } from "jive-abstract-library";
import { PackageJsonSchema, type PackageJson } from "../../public/manifest";
import { verifyPackageSchema, writePackageSchema } from "../../public/package-schema";
import { resourceModules } from "../index";
import type { IPackage } from "./interface";

export class PackageImpl extends implementing(resourceModules.Package).uses(FileSystem.FileSystem) implements IPackage {
  *load(): EffectGen<PackageJson, string> {
    return yield* pipe(loadPackageJson(PackageJsonSchema), Effect.provideService(FileSystem.FileSystem, this.getDependency(FileSystem.FileSystem)));
  }

  *writeSchema(): EffectGen<boolean, string> {
    const rootDir = yield* packageRootDir;
    return yield* pipe(
      writePackageSchema({ rootDir, schema: PackageJsonSchema }),
      Effect.provideService(FileSystem.FileSystem, this.getDependency(FileSystem.FileSystem)),
    );
  }

  *verifySchema(packageJson: PackageJson): EffectGen<void, string> {
    const rootDir = yield* packageRootDir;
    return yield* pipe(
      verifyPackageSchema({ rootDir, packageJson, schema: PackageJsonSchema }),
      Effect.provideService(FileSystem.FileSystem, this.getDependency(FileSystem.FileSystem)),
    );
  }
}
