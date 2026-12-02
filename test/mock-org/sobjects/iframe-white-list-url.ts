import { created, existing, failure, noContent, ok, type SObjectHandler } from "./handler.js";

/** API 68 `IframeWhiteListUrl` columns this provider reads and writes. */
const FIELDS = ["Url", "Context"] as const;

export const iframeWhiteListUrl: SObjectHandler = {
  name: "IframeWhiteListUrl",
  idPrefix: "6TS",
  fields: FIELDS,
  handle(call) {
    const { ctx, method, body } = call;
    if (method === "POST") {
      const urlValue = typeof body?.Url === "string" ? body.Url : undefined;
      const context = typeof body?.Context === "string" ? body.Context : undefined;
      if (urlValue === undefined || context === undefined) {
        return failure(400, "REQUIRED_FIELD_MISSING", "Required fields missing");
      }
      if (ctx.store.list("IframeWhiteListUrl").some((row) => row.Url === urlValue)) {
        return failure(400, "DUPLICATE_VALUE", "duplicate url");
      }
      const id = ctx.store.nextId("6TS");
      ctx.store.seed("IframeWhiteListUrl", id, { Url: urlValue, Context: context });
      return created(id);
    }
    const loaded = existing(ctx, "IframeWhiteListUrl", call.id, 404);
    if ("result" in loaded) {
      return loaded.result;
    }
    if (method === "GET") {
      return ok({ ...loaded.row });
    }
    if (method === "PATCH" && body !== undefined) {
      const nextUrl = typeof body.Url === "string" ? body.Url : loaded.row.Url;
      if (ctx.store.list("IframeWhiteListUrl").some((row) => row.Id !== loaded.row.Id && row.Url === nextUrl)) {
        return failure(400, "DUPLICATE_VALUE", "duplicate url");
      }
      ctx.store.edit("IframeWhiteListUrl", String(loaded.row.Id), body);
      return noContent();
    }
    if (method === "DELETE") {
      ctx.store.remove("IframeWhiteListUrl", String(loaded.row.Id));
      return noContent();
    }
    return undefined;
  },
};
