import type { Infer } from "convex/values";
import type {
  ExtensionPageFlow,
  ExtensionPageFlowSchema,
  ExtensionPageFlowStep,
  ExtensionPageFlowStepSchema,
  LabelMatcher,
  LabelMatcherSchema,
  WaitForCondition,
  WaitForConditionSchema,
  extensionPageFlow,
  extensionPageFlowStep,
} from "./extension-page-flow";

type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends (<T>() => T extends B ? 1 : 2) ? true : false;
type Check<T extends true> = T;

type Mutable<T> = T extends ReadonlyArray<infer U>
  ? Array<Mutable<U>>
  : T extends object
    ? { -readonly [K in keyof T]: Mutable<T[K]> }
    : T;

export type LabelMatcherSchemaMatchesType = Check<Equal<typeof LabelMatcherSchema.Type, LabelMatcher>>;
export type WaitForConditionSchemaMatchesType = Check<Equal<typeof WaitForConditionSchema.Type, WaitForCondition>>;
export type ExtensionPageFlowStepSchemaMatchesType = Check<Equal<typeof ExtensionPageFlowStepSchema.Type, ExtensionPageFlowStep>>;
export type ExtensionPageFlowSchemaMatchesType = Check<Equal<typeof ExtensionPageFlowSchema.Type, ExtensionPageFlow>>;

// Convex `v.array` infers mutable arrays and `v.optional` allows `| undefined` under exactOptionalPropertyTypes,
// so verify every field and union member matches both directions.
export type ExtensionPageFlowMatchesConvexValidator = Check<Mutable<ExtensionPageFlow> extends Infer<typeof extensionPageFlow> ? true : false>;
export type ExtensionPageFlowKeysMatchConvexValidator = Check<Equal<keyof ExtensionPageFlow, keyof Infer<typeof extensionPageFlow>>>;
export type ExtensionPageFlowStepMatchesConvexValidator = Check<Mutable<ExtensionPageFlowStep> extends Infer<typeof extensionPageFlowStep> ? true : false>;
export type ExtensionPageFlowStepKindsMatchConvexValidator = Check<Equal<ExtensionPageFlowStep["kind"], Infer<typeof extensionPageFlowStep>["kind"]>>;
