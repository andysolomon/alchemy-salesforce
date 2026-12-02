import type { OrgContext } from "./context.js";
import { firstUnknownField, unknownFieldMessage } from "./fields.js";
import { apiError, type ApiResult } from "./http.js";

/** Dispatch one sObject row call. Unknown names are NOT_FOUND. */
export const handleSObject = (
  ctx: OrgContext,
  method: string,
  resource: string,
  id: string | undefined,
  body: Record<string, unknown> | undefined,
  tooling: boolean,
): ApiResult => {
  const handler = ctx.handlers.get(resource);
  if (handler === undefined) {
    return apiError(404, "NOT_FOUND", "The requested resource does not exist");
  }
  const fault = ctx.faults.take({ method, resource, sobject: resource, body });
  if (fault !== undefined) {
    return fault;
  }
  if (
    handler.skipFieldCheck !== true &&
    body !== undefined &&
    (method === "POST" || method === "PATCH")
  ) {
    const unknown = firstUnknownField(handler.fields, body, handler.allowCustomFields === true);
    if (unknown !== undefined) {
      return apiError(400, "INVALID_FIELD", unknownFieldMessage(resource, unknown));
    }
  }
  const result = handler.handle?.({ method, id, body, tooling, ctx });
  if (result !== undefined) {
    return result;
  }
  return apiError(405, "METHOD_NOT_ALLOWED", `Unsupported ${method} ${resource}`);
};
