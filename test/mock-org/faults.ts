import type { ApiResult } from "./http.js";

export interface FaultRequest {
  readonly method: string;
  readonly resource: string;
  readonly sobject?: string;
  readonly body?: unknown;
}

/**
 * One scheduled failure. `sobject` matches the REST sObject name (and the
 * recorded resource, for sObject routes). `resource` matches the recorded
 * resource (`query`, `credential`, `graph`, `seed`, …). Omit both to match
 * every request of that method. `times` defaults to 1.
 */
export interface FailNext {
  readonly method?: string;
  readonly sobject?: string;
  readonly resource?: string;
  readonly errorCode: string;
  readonly message?: string;
  readonly status?: number;
  readonly times?: number;
}

interface FaultRule {
  readonly kind: "once" | "installed";
  remaining: number;
  match(request: FaultRequest): boolean;
  /** `undefined` means this rule does not apply to this particular body. */
  respond(request: FaultRequest): ApiResult | undefined;
}

const same = (left: string, right: string): boolean => left.toUpperCase() === right.toUpperCase();

/** Generic fault injection shared by sObject, Connect, composite, and query routes. */
export class Faults {
  private readonly rules: FaultRule[] = [];

  failNext(spec: FailNext): void {
    const times = spec.times ?? 1;
    this.rules.push({
      kind: "once",
      remaining: times,
      match: (request) => {
        if (spec.method !== undefined && !same(spec.method, request.method)) {
          return false;
        }
        if (spec.sobject !== undefined) {
          const target = request.sobject ?? request.resource;
          if (target !== spec.sobject) {
            return false;
          }
        }
        if (spec.resource !== undefined && request.resource !== spec.resource) {
          return false;
        }
        return true;
      },
      respond: () => ({
        status: spec.status ?? 400,
        body: [
          {
            message: spec.message ?? spec.errorCode,
            errorCode: spec.errorCode,
          },
        ],
      }),
    });
  }

  /** A rule that stays across requests. `reset` does not remove it. */
  install(rule: Omit<FaultRule, "kind" | "remaining"> & { readonly times?: number }): void {
    this.rules.push({
      kind: "installed",
      remaining: rule.times ?? Number.POSITIVE_INFINITY,
      match: rule.match,
      respond: rule.respond,
    });
  }

  take(request: FaultRequest): ApiResult | undefined {
    const ordered = [
      ...this.rules.filter((rule) => rule.kind === "once"),
      ...this.rules.filter((rule) => rule.kind === "installed"),
    ];
    for (const rule of ordered) {
      if (rule.remaining <= 0) {
        continue;
      }
      if (!rule.match(request)) {
        continue;
      }
      const response = rule.respond(request);
      if (response === undefined) {
        continue;
      }
      if (Number.isFinite(rule.remaining)) {
        rule.remaining -= 1;
      }
      return response;
    }
    return undefined;
  }

  reset(): void {
    for (let index = this.rules.length - 1; index >= 0; index -= 1) {
      const rule = this.rules[index];
      if (rule !== undefined && rule.kind === "once") {
        this.rules.splice(index, 1);
      }
    }
  }
}
