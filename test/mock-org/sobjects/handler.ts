import type { OrgContext } from "../context.js";
import type { ApiResult } from "../http.js";
import type { SfRecord } from "../store.js";

export interface SObjectCall {
  readonly method: string;
  readonly id: string | undefined;
  readonly body: Record<string, unknown> | undefined;
  readonly tooling: boolean;
  readonly ctx: OrgContext;
}

/**
 * One sObject. The generic router, SOQL, field checks, and seed helpers all
 * use this description, so a new resource is a new module plus one registration.
 *
 * `fields` is the create/update allowlist: columns this provider reads or
 * writes, taken from the API 68 object reference for that sObject.
 */
export interface SObjectHandler {
  readonly name: string;
  readonly idPrefix: string;
  readonly fields: readonly string[];
  readonly allowCustomFields?: boolean;
  /** Tooling API only. A data-API call gets 404. */
  readonly toolingOnly?: boolean;
  /** The handler reports its own unknown-field error. */
  readonly skipFieldCheck?: boolean;
  present?(record: SfRecord, ctx: OrgContext): SfRecord;
  /** Replace `store.list` as the SOQL source. */
  rows?(ctx: OrgContext): SfRecord[];
  /** REST row route. `undefined` becomes 405. Omit when the sObject is query-only. */
  handle?(call: SObjectCall): ApiResult | undefined;
}

export const created = (id: string): ApiResult => ({
  status: 201,
  body: { id, success: true, errors: [] },
});

export const noContent = (): ApiResult => ({ status: 204 });

export const ok = (body: unknown): ApiResult => ({ status: 200, body });

export const failure = (status: number, errorCode: string, message: string): ApiResult => ({
  status,
  body: [{ message, errorCode }],
});

export const existing = (
  ctx: OrgContext,
  sobject: string,
  id: string | undefined,
  missing: 400 | 404,
): { readonly row: SfRecord } | { readonly result: ApiResult } => {
  if (id === undefined) {
    return {
      result:
        missing === 400
          ? failure(400, "REQUIRED_FIELD_MISSING", "Id required")
          : failure(404, "NOT_FOUND", "The requested resource does not exist"),
    };
  }
  const row = ctx.store.get(sobject, id);
  if (row === undefined) {
    return { result: failure(404, "NOT_FOUND", "The requested resource does not exist") };
  }
  return { row };
};
