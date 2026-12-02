import { created, failure, noContent, ok, type SObjectHandler } from "./handler.js";

/**
 * Tooling API `RemoteProxy`. The REST body is `FullName` plus `Metadata`,
 * which is how the Tooling object reference (API 68) accepts this type.
 * Queried rows use the flat columns below.
 */
const QUERY_FIELDS = ["SiteName", "EndpointUrl", "IsActive", "ProtocolMismatch", "Description"] as const;

const metaOf = (body: Record<string, unknown> | undefined): Record<string, unknown> | undefined => {
  const metadata = body?.Metadata;
  if (metadata !== null && typeof metadata === "object" && !Array.isArray(metadata)) {
    return metadata as Record<string, unknown>;
  }
  return undefined;
};

export const remoteProxy: SObjectHandler = {
  name: "RemoteProxy",
  idPrefix: "0rp",
  fields: ["FullName", "Metadata", ...QUERY_FIELDS],
  toolingOnly: true,
  // Flat tooling columns are rejected with FIELD_INTEGRITY_EXCEPTION, not INVALID_FIELD.
  skipFieldCheck: true,
  handle(call) {
    if (!call.tooling) {
      return failure(404, "NOT_FOUND", "RemoteProxy is a Tooling API object");
    }
    const { ctx, method, body } = call;
    if (method === "POST") {
      if (
        body !== undefined &&
        ("EndpointUrl" in body || "SiteName" in body || "IsActive" in body || "ProtocolMismatch" in body)
      ) {
        return failure(
          400,
          "FIELD_INTEGRITY_EXCEPTION",
          "Only the Metadata and FullName fields may be specified on RemoteProxy",
        );
      }
      if (body !== undefined) {
        const unknown = Object.keys(body).find((key) => key !== "FullName" && key !== "Metadata");
        if (unknown !== undefined) {
          return failure(400, "INVALID_FIELD", `No such column '${unknown}' on sobject of type RemoteProxy`);
        }
      }
      const fullName = typeof body?.FullName === "string" ? body.FullName : undefined;
      const meta = metaOf(body);
      const endpoint = typeof meta?.url === "string" ? meta.url : undefined;
      if (fullName === undefined || endpoint === undefined) {
        return failure(400, "REQUIRED_FIELD_MISSING", "You must provide a valid Metadata field for RemoteProxy");
      }
      if (ctx.store.list("RemoteProxy").some((site) => site.SiteName === fullName)) {
        return failure(400, "DUPLICATE_VALUE", "duplicate remote site");
      }
      const id = ctx.store.nextId("0rp");
      ctx.store.seed("RemoteProxy", id, {
        SiteName: fullName,
        EndpointUrl: endpoint,
        IsActive: meta?.isActive === true,
        ProtocolMismatch: meta?.disableProtocolSecurity === true,
        Description: typeof meta?.description === "string" ? meta.description : null,
      });
      return created(id);
    }
    if (call.id === undefined) {
      return failure(400, "REQUIRED_FIELD_MISSING", "Id required");
    }
    const remote = ctx.store.get("RemoteProxy", call.id);
    if (remote === undefined) {
      return failure(404, "NOT_FOUND", "The requested resource does not exist");
    }
    if (method === "GET") {
      return ok(remote);
    }
    if (method === "PATCH") {
      const meta = metaOf(body);
      if (meta === undefined) {
        return failure(400, "FIELD_INTEGRITY_EXCEPTION", "Only the Metadata field may be updated on RemoteProxy");
      }
      if (body !== undefined) {
        const unknown = Object.keys(body).find((key) => key !== "Metadata" && key !== "FullName");
        if (unknown !== undefined) {
          return failure(400, "INVALID_FIELD", `No such column '${unknown}' on sobject of type RemoteProxy`);
        }
      }
      ctx.store.seed("RemoteProxy", call.id, {
        ...remote,
        EndpointUrl: typeof meta.url === "string" ? meta.url : remote.EndpointUrl,
        IsActive: typeof meta.isActive === "boolean" ? meta.isActive : remote.IsActive,
        ProtocolMismatch:
          typeof meta.disableProtocolSecurity === "boolean" ? meta.disableProtocolSecurity : remote.ProtocolMismatch,
        Description:
          meta.description === null ? null : typeof meta.description === "string" ? meta.description : remote.Description,
      });
      return noContent();
    }
    if (method === "DELETE") {
      ctx.store.remove("RemoteProxy", call.id);
      return noContent();
    }
    return undefined;
  },
};
