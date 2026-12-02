import { created, existing, failure, noContent, ok, type SObjectHandler } from "./handler.js";

const DIRECTIVES = [
  "IsApplicableToConnectSrc",
  "IsApplicableToFontSrc",
  "IsApplicableToFrameSrc",
  "IsApplicableToImgSrc",
  "IsApplicableToMediaSrc",
  "IsApplicableToStyleSrc",
] as const;

/** API 68 `CspTrustedSite` columns this provider reads and writes. */
const FIELDS = [
  "DeveloperName",
  "MasterLabel",
  "EndpointUrl",
  "IsActive",
  "Context",
  "Description",
  ...DIRECTIVES,
] as const;

export const cspTrustedSite: SObjectHandler = {
  name: "CspTrustedSite",
  idPrefix: "0CS",
  fields: FIELDS,
  handle(call) {
    const { ctx, method, body } = call;
    if (method === "POST") {
      const name = typeof body?.DeveloperName === "string" ? body.DeveloperName : undefined;
      if (name === undefined || typeof body?.EndpointUrl !== "string" || typeof body.MasterLabel !== "string") {
        return failure(400, "REQUIRED_FIELD_MISSING", "Required fields missing");
      }
      if (ctx.store.list("CspTrustedSite").some((site) => site.DeveloperName === name)) {
        return failure(400, "DUPLICATE_DEVELOPER_NAME", "duplicate developer name");
      }
      if (!DIRECTIVES.some((field) => body[field] === true)) {
        return failure(400, "FIELD_INTEGRITY_EXCEPTION", "at least one directive is required");
      }
      const id = ctx.store.nextId("0CS");
      ctx.store.seed("CspTrustedSite", id, {
        DeveloperName: name,
        MasterLabel: body.MasterLabel,
        EndpointUrl: body.EndpointUrl,
        IsActive: body.IsActive === true,
        Context: typeof body.Context === "string" ? body.Context : "All",
        Description: typeof body.Description === "string" ? body.Description : null,
        IsApplicableToConnectSrc: body.IsApplicableToConnectSrc === true,
        IsApplicableToFontSrc: body.IsApplicableToFontSrc === true,
        IsApplicableToFrameSrc: body.IsApplicableToFrameSrc === true,
        IsApplicableToImgSrc: body.IsApplicableToImgSrc === true,
        IsApplicableToMediaSrc: body.IsApplicableToMediaSrc === true,
        IsApplicableToStyleSrc: body.IsApplicableToStyleSrc === true,
      });
      return created(id);
    }
    const loaded = existing(ctx, "CspTrustedSite", call.id, 400);
    if ("result" in loaded) {
      return loaded.result;
    }
    if (method === "GET") {
      return ok(loaded.row);
    }
    if (method === "PATCH" && body !== undefined) {
      const next = { ...loaded.row };
      for (const [key, value] of Object.entries(body)) {
        next[key] = value;
      }
      ctx.store.seed("CspTrustedSite", String(loaded.row.Id), next);
      return noContent();
    }
    if (method === "DELETE") {
      ctx.store.remove("CspTrustedSite", String(loaded.row.Id));
      return noContent();
    }
    return undefined;
  },
};
