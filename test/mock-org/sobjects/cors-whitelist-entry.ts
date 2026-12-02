import { created, existing, failure, noContent, ok, type SObjectHandler } from "./handler.js";

/** API 68 `CorsWhitelistEntry` columns this provider reads and writes. */
const FIELDS = ["DeveloperName", "MasterLabel", "UrlPattern"] as const;

export const corsWhitelistEntry: SObjectHandler = {
  name: "CorsWhitelistEntry",
  idPrefix: "0vy",
  fields: FIELDS,
  handle(call) {
    const { ctx, method, body } = call;
    if (method === "POST") {
      const name = typeof body?.DeveloperName === "string" ? body.DeveloperName : undefined;
      if (name === undefined || typeof body?.UrlPattern !== "string" || typeof body.MasterLabel !== "string") {
        return failure(400, "REQUIRED_FIELD_MISSING", "Required fields missing");
      }
      if (ctx.store.list("CorsWhitelistEntry").some((origin) => origin.DeveloperName === name)) {
        return failure(400, "DUPLICATE_DEVELOPER_NAME", "duplicate developer name");
      }
      const id = ctx.store.nextId("0vy");
      ctx.store.seed("CorsWhitelistEntry", id, {
        DeveloperName: name,
        MasterLabel: body.MasterLabel,
        UrlPattern: body.UrlPattern,
      });
      return created(id);
    }
    const loaded = existing(ctx, "CorsWhitelistEntry", call.id, 404);
    if ("result" in loaded) {
      return loaded.result;
    }
    if (method === "GET") {
      return ok({ ...loaded.row });
    }
    if (method === "PATCH" && body !== undefined) {
      ctx.store.edit("CorsWhitelistEntry", String(loaded.row.Id), body);
      return noContent();
    }
    if (method === "DELETE") {
      ctx.store.remove("CorsWhitelistEntry", String(loaded.row.Id));
      return noContent();
    }
    return undefined;
  },
};
