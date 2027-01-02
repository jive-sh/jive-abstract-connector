import { interfaces } from "effective-modules";
import type { IComponentPackage } from "./component-package/interface";
import type { IConnectorManifest } from "./connector-manifest/interface";
import type { IContract } from "./contract/interface";
import type { IConvexCli } from "./convex-cli/interface";
import type { IExampleApp } from "./example-app/interface";
import type { IPackage } from "./package/interface";
import type { IPackageIndexWait } from "./package-index-wait/interface";
import type { IProcess } from "./process/interface";
import type { IRelease } from "./release/interface";
import type { IScaffold } from "./scaffold/interface";
import type { ISignInProbe } from "./sign-in-probe/interface";
import type { ITypeScript } from "./typescript/interface";

export enum ResourceModules {
  Process = "Process",
  Package = "Package",
  TypeScript = "TypeScript",
  ConvexCli = "ConvexCli",
  ComponentPackage = "ComponentPackage",
  ConnectorManifest = "ConnectorManifest",
  Contract = "Contract",
  ExampleApp = "ExampleApp",
  PackageIndexWait = "PackageIndexWait",
  Release = "Release",
  Scaffold = "Scaffold",
  SignInProbe = "SignInProbe",
}

export const resourceModules = interfaces<
  ResourceModules,
  {
    Process: IProcess;
    Package: IPackage;
    TypeScript: ITypeScript;
    ConvexCli: IConvexCli;
    ComponentPackage: IComponentPackage;
    ConnectorManifest: IConnectorManifest;
    Contract: IContract;
    ExampleApp: IExampleApp;
    PackageIndexWait: IPackageIndexWait;
    Release: IRelease;
    Scaffold: IScaffold;
    SignInProbe: ISignInProbe;
  }
>(ResourceModules);
