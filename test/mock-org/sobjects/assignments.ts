import type { OrgContext } from "../context.js";
import type { SfRecord } from "../store.js";
import { created, existing, failure, noContent, ok, type SObjectHandler } from "./handler.js";

const assignmentView = (ctx: OrgContext, assignment: SfRecord): SfRecord => {
  const user = ctx.store.list("User").find((candidate) => candidate.Id === assignment.AssigneeId);
  const permissionSet = ctx.store.list("PermissionSet").find((candidate) => candidate.Id === assignment.PermissionSetId);
  const groupId = assignment.PermissionSetGroupId;
  const group = typeof groupId === "string" ? ctx.store.get("PermissionSetGroup", groupId) : undefined;
  return {
    Id: assignment.Id,
    AssigneeId: assignment.AssigneeId,
    PermissionSetId: assignment.PermissionSetId,
    PermissionSetGroupId: assignment.PermissionSetGroupId,
    PermissionSetGroup:
      group === undefined ? null : { DeveloperName: group.DeveloperName, NamespacePrefix: group.NamespacePrefix },
    Assignee: user === undefined ? null : { Username: user.Username },
    PermissionSet:
      permissionSet === undefined
        ? null
        : {
            Name: permissionSet.Name,
            NamespacePrefix: permissionSet.NamespacePrefix,
            IsOwnedByProfile: permissionSet.IsOwnedByProfile,
          },
  };
};

const licenseView = (ctx: OrgContext, row: SfRecord): SfRecord => {
  const user = ctx.store.list("User").find((candidate) => candidate.Id === row.AssigneeId);
  const license =
    typeof row.PermissionSetLicenseId === "string"
      ? ctx.store.get("PermissionSetLicense", row.PermissionSetLicenseId)
      : undefined;
  return {
    Id: row.Id,
    AssigneeId: row.AssigneeId,
    PermissionSetLicenseId: row.PermissionSetLicenseId,
    Assignee: user === undefined ? null : { Username: user.Username },
    PermissionSetLicense: license === undefined ? null : { DeveloperName: license.DeveloperName },
  };
};

/** API 68 `PermissionSetAssignment` columns this provider reads and writes. */
export const permissionSetAssignment: SObjectHandler = {
  name: "PermissionSetAssignment",
  idPrefix: "0Pa",
  fields: ["AssigneeId", "PermissionSetId", "PermissionSetGroupId"],
  present: (record, ctx) => assignmentView(ctx, record),
  handle(call) {
    const { ctx, method, body } = call;
    if (method === "POST") {
      const assigneeId = typeof body?.AssigneeId === "string" ? body.AssigneeId : undefined;
      const groupId = typeof body?.PermissionSetGroupId === "string" ? body.PermissionSetGroupId : undefined;
      if (groupId !== undefined) {
        const group = ctx.store.get("PermissionSetGroup", groupId);
        if (assigneeId === undefined || group === undefined) {
          return failure(400, "INVALID_CROSS_REFERENCE_KEY", "invalid cross reference id");
        }
        if (group.Status === "Updating") {
          return failure(400, "FIELD_INTEGRITY_EXCEPTION", "permission set group is being recalculated");
        }
        if (
          ctx.store
            .list("PermissionSetAssignment")
            .some((assignment) => assignment.AssigneeId === assigneeId && assignment.PermissionSetGroupId === groupId)
        ) {
          return failure(400, "DUPLICATE_VALUE", "duplicate assignment");
        }
        const id = ctx.store.nextId("0Pa");
        // Salesforce points PermissionSetId at the group's aggregate permission set.
        ctx.store.seed("PermissionSetAssignment", id, {
          AssigneeId: assigneeId,
          PermissionSetId: `0PSG${groupId.slice(4)}`,
          PermissionSetGroupId: groupId,
        });
        return created(id);
      }
      const permissionSetId = typeof body?.PermissionSetId === "string" ? body.PermissionSetId : undefined;
      if (assigneeId === undefined || permissionSetId === undefined) {
        return failure(400, "REQUIRED_FIELD_MISSING", "Required fields missing");
      }
      if (
        ctx.store
          .list("PermissionSetAssignment")
          .some(
            (assignment) => assignment.AssigneeId === assigneeId && assignment.PermissionSetId === permissionSetId,
          )
      ) {
        return failure(400, "DUPLICATE_VALUE", "duplicate assignment");
      }
      const id = ctx.store.nextId("0Pa");
      ctx.store.seed("PermissionSetAssignment", id, {
        AssigneeId: assigneeId,
        PermissionSetId: permissionSetId,
        PermissionSetGroupId: null,
      });
      return created(id);
    }
    const loaded = existing(ctx, "PermissionSetAssignment", call.id, 400);
    if ("result" in loaded) {
      return loaded.result;
    }
    if (method === "GET") {
      return ok(assignmentView(ctx, loaded.row));
    }
    if (method === "DELETE") {
      ctx.store.remove("PermissionSetAssignment", String(loaded.row.Id));
      return noContent();
    }
    return undefined;
  },
};

/** API 68 `PermissionSetLicenseAssign` columns this provider reads and writes. */
export const permissionSetLicenseAssign: SObjectHandler = {
  name: "PermissionSetLicenseAssign",
  idPrefix: "2LA",
  fields: ["AssigneeId", "PermissionSetLicenseId"],
  present: (record, ctx) => licenseView(ctx, record),
  handle(call) {
    const { ctx, method, body } = call;
    if (method === "POST") {
      const assigneeId = typeof body?.AssigneeId === "string" ? body.AssigneeId : undefined;
      const permissionSetLicenseId =
        typeof body?.PermissionSetLicenseId === "string" ? body.PermissionSetLicenseId : undefined;
      if (
        assigneeId === undefined ||
        permissionSetLicenseId === undefined ||
        ctx.store.get("User", assigneeId) === undefined ||
        ctx.store.get("PermissionSetLicense", permissionSetLicenseId) === undefined
      ) {
        return failure(400, "INVALID_CROSS_REFERENCE_KEY", "invalid cross reference id");
      }
      const duplicate = ctx.store
        .list("PermissionSetLicenseAssign")
        .some((row) => row.AssigneeId === assigneeId && row.PermissionSetLicenseId === permissionSetLicenseId);
      if (duplicate) {
        return failure(400, "DUPLICATE_VALUE", "duplicate assignment");
      }
      const id = ctx.store.nextId("2LA");
      ctx.store.seed("PermissionSetLicenseAssign", id, { AssigneeId: assigneeId, PermissionSetLicenseId: permissionSetLicenseId });
      return created(id);
    }
    const loaded = existing(ctx, "PermissionSetLicenseAssign", call.id, 400);
    if ("result" in loaded) {
      return loaded.result;
    }
    if (method === "GET") {
      return ok(licenseView(ctx, loaded.row));
    }
    if (method === "DELETE") {
      ctx.store.remove("PermissionSetLicenseAssign", String(loaded.row.Id));
      return noContent();
    }
    return undefined;
  },
};

/** API 68 `SetupEntityAccess` columns this provider reads and writes. */
export const setupEntityAccess: SObjectHandler = {
  name: "SetupEntityAccess",
  idPrefix: "0J0",
  fields: ["ParentId", "SetupEntityId"],
  handle(call) {
    const { ctx, method, body } = call;
    if (method === "POST") {
      const parentId = typeof body?.ParentId === "string" ? body.ParentId : undefined;
      const setupEntityId = typeof body?.SetupEntityId === "string" ? body.SetupEntityId : undefined;
      if (parentId === undefined || setupEntityId === undefined) {
        return failure(400, "REQUIRED_FIELD_MISSING", "ParentId and SetupEntityId are required");
      }
      const duplicate = ctx.store
        .list("SetupEntityAccess")
        .some((row) => row.ParentId === parentId && row.SetupEntityId === setupEntityId);
      if (duplicate) {
        return failure(400, "DUPLICATE_VALUE", "duplicate setup entity access");
      }
      const id = ctx.store.nextId("0J0");
      ctx.store.seed("SetupEntityAccess", id, { ParentId: parentId, SetupEntityId: setupEntityId });
      return created(id);
    }
    if (method === "PATCH") {
      return failure(405, "METHOD_NOT_ALLOWED", "SetupEntityAccess cannot be updated");
    }
    const loaded = existing(ctx, "SetupEntityAccess", call.id, 400);
    if ("result" in loaded) {
      return loaded.result;
    }
    if (method === "GET") {
      return ok(loaded.row);
    }
    if (method === "DELETE") {
      ctx.store.remove("SetupEntityAccess", String(loaded.row.Id));
      return noContent();
    }
    return undefined;
  },
};
