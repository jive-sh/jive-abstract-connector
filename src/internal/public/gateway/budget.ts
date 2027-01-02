import { Option } from "effect";

/**
 * Per-org / per-connector call budget port checked BEFORE secret unsealing or Dynamic Worker isolate loading.
 */

export type GatewayBudgetScope = "rpc" | "webhook";

export interface GatewayBudgetConsumeInput {
  readonly organizationUuid: string;
  readonly connector: string;
  readonly scope: GatewayBudgetScope;
  readonly nowMs: number;
}

export interface GatewayBudgetAllowed {
  readonly allowed: true;
  readonly remaining: number;
  readonly resetAtMs: number;
}

export interface GatewayBudgetExceeded {
  readonly allowed: false;
  readonly retryAfterSeconds: number;
  readonly resetAtMs: number;
}

export type GatewayBudgetDecision = GatewayBudgetAllowed | GatewayBudgetExceeded;

/** Port enforcing per-org / per-connector call budgets BEFORE secret unsealing or Dynamic Worker loading. */
export interface GatewayBudgetPort {
  consume(input: GatewayBudgetConsumeInput): Promise<GatewayBudgetDecision> | GatewayBudgetDecision;
}

export interface InMemoryGatewayBudgetPortOptions {
  readonly maxCallsPerWindow: number;
  readonly windowMs: number;
}

interface BudgetWindowBucket {
  readonly windowStartMs: number;
  readonly count: number;
}

/** Creates an in-memory fixed-window per-org / per-connector `GatewayBudgetPort` for unit tests and harnesses. */
export function createInMemoryGatewayBudgetPort(options: InMemoryGatewayBudgetPortOptions): GatewayBudgetPort {
  if (!Number.isInteger(options.maxCallsPerWindow) || options.maxCallsPerWindow < 0) {
    throw new Error("maxCallsPerWindow must be a non-negative integer");
  }
  if (!Number.isInteger(options.windowMs) || options.windowMs < 1) {
    throw new Error("windowMs must be a positive integer");
  }

  const buckets = new Map<string, BudgetWindowBucket>();

  return {
    consume: (input: GatewayBudgetConsumeInput): GatewayBudgetDecision => {
      if (options.maxCallsPerWindow === 0) {
        return {
          allowed: false,
          retryAfterSeconds: Math.max(1, Math.ceil(options.windowMs / 1000)),
          resetAtMs: input.nowMs + options.windowMs,
        };
      }
      const key = `${input.scope}:${input.organizationUuid}:${input.connector}`;
      const maybeExisting = Option.fromUndefinedOr(buckets.get(key));
      if (Option.isNone(maybeExisting) || input.nowMs >= maybeExisting.value.windowStartMs + options.windowMs) {
        const resetAtMs = input.nowMs + options.windowMs;
        buckets.set(key, { windowStartMs: input.nowMs, count: 1 });
        return { allowed: true, remaining: options.maxCallsPerWindow - 1, resetAtMs };
      }

      const existing = maybeExisting.value;
      const resetAtMs = existing.windowStartMs + options.windowMs;
      if (existing.count >= options.maxCallsPerWindow) {
        const retryAfterSeconds = Math.max(1, Math.ceil((resetAtMs - input.nowMs) / 1000));
        return { allowed: false, retryAfterSeconds, resetAtMs };
      }

      const nextCount = existing.count + 1;
      buckets.set(key, { windowStartMs: existing.windowStartMs, count: nextCount });
      return { allowed: true, remaining: options.maxCallsPerWindow - nextCount, resetAtMs };
    },
  };
}
