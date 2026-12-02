import { created, existing, failure, noContent, ok, type SObjectHandler } from "./handler.js";

/** API 68 `RedirectWhitelistUrl` columns this provider reads and writes. */
const FIELDS = ["DeveloperName", "MasterLabel", "Url"] as const;

export const redirectWhitelistUrl: SObjectHandler = {
  name: "RedirectWhitelistUrl",
  idPrefix: "9V6",
  fields: FIELDS,
  handle(call) {
    const { ctx, method, body } = call;
    if (method === "POST") {
      const name = typeof body?.DeveloperName === "string" ? body.DeveloperName : undefined;
      if (name === undefined || typeof body?.Url !== "string" || typeof body.MasterLabel !== "string") {
        return failure(400, "REQUIRED_FIELD_MISSING", "Required fields missing");
      }
      if (ctx.store.list("RedirectWhitelistUrl").some((row) => row.DeveloperName === name)) {
        return failure(400, "DUPLICATE_DEVELOPER_NAME", "duplicate developer name");
      }
      const id = ctx.store.nextId("9V6");
      ctx.store.seed("RedirectWhitelistUrl", id, {
        DeveloperName: name,
        MasterLabel: body.MasterLabel,
        Url: body.Url,
      });
      return created(id);
    }
    const loaded = existing(ctx, "RedirectWhitelistUrl", call.id, 404);
    if ("result" in loaded) {
      return loaded.result;
    }
    if (method === "GET") {
      return ok({ ...loaded.row });
    }
    if (method === "PATCH" && body !== undefined) {
      const nextName = typeof body.DeveloperName === "string" ? body.DeveloperName : loaded.row.DeveloperName;
      if (
        ctx.store
          .list("RedirectWhitelistUrl")
          .some((row) => row.Id !== loaded.row.Id && row.DeveloperName === nextName)
      ) {
        return failure(400, "DUPLICATE_DEVELOPER_NAME", "duplicate developer name");
      }
      ctx.store.edit("RedirectWhitelistUrl", String(loaded.row.Id), body);
      return noContent();
    }
    if (method === "DELETE") {
      ctx.store.remove("RedirectWhitelistUrl", String(loaded.row.Id));
      return noContent();
    }
    return undefined;
  },
};
