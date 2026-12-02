import { Resource, type Resource as ResourceInstance } from "alchemy";
import { isResolved } from "alchemy/Diff";
import * as Provider from "alchemy/Provider";
import * as Effect from "effect/Effect";
import { queryRecords, request, sobjectPath } from "./api.js";
import { connectionFor, targetOrgChanged, type ResolvedConnection } from "./connection.js";
import { isNotFound, SalesforceApiError, SalesforceValidationError } from "./errors.js";
import { requireUser } from "./PermissionSetAssignment.js";
import { soqlString } from "./soql.js";

export interface PermissionSetLicenseAssignProps {
  /** sf alias of the org that owns this assignment. Omit for the default org. */
  readonly targetOrg?: string;
  /**
   * `PermissionSetLicense.DeveloperName`, for example `SalesUserPsl`.
   * This provider does not create the license.
   */
  readonly permissionSetLicense: string;
  /** Existing user. Matched with `User.Username`. */
  readonly username: string;
}

export interface PermissionSetLicenseAssignAttributes {
  readonly id: string;
  readonly assigneeId: string;
  readonly permissionSetLicenseId: string;
  readonly username: string;
  readonly permissionSetLicense: string;
}

export type PermissionSetLicenseAssign = ResourceInstance<
  "Salesforce.PermissionSetLicenseAssign",
  PermissionSetLicenseAssignProps,
  PermissionSetLicenseAssignAttributes
>;

export const PermissionSetLicenseAssign = Resource<PermissionSetLicenseAssign>(
  "Salesforce.PermissionSetLicenseAssign",
);

interface NormalizedLicenseAssignment {
  readonly permissionSetLicense: string;
  readonly username: string;
}

const ROW_FIELDS =
  "Id, AssigneeId, PermissionSetLicenseId, Assignee.Username, PermissionSetLicense.DeveloperName";

const USER_LINK = "Permission set license assignment only links an existing user.";

const stringField = (record: Record<string, unknown>, key: string): string | undefined => {
  const value = record[key];
  return typeof value === "string" ? value : undefined;
};

const nestedString = (record: Record<string, unknown>, parent: string, key: string): string | undefined => {
  const child = record[parent];
  if (child === null || typeof child !== "object" || Array.isArray(child)) {
    return undefined;
  }
  return stringField(child as Record<string, unknown>, key);
};

const normalize = (
  props: PermissionSetLicenseAssignProps,
): Effect.Effect<NormalizedLicenseAssignment, SalesforceValidationError> => {
  const username = props.username.trim();
  const permissionSetLicense = props.permissionSetLicense.trim();
  if (username.length === 0 || username.length > 80) {
    return Effect.fail(
      new SalesforceValidationError({
        message: "PermissionSetLicenseAssign username must be 1 to 80 characters.",
      }),
    );
  }
  if (permissionSetLicense.length === 0 || permissionSetLicense.length > 80) {
    return Effect.fail(
      new SalesforceValidationError({
        message: "PermissionSetLicenseAssign permissionSetLicense must be 1 to 80 characters.",
      }),
    );
  }
  return Effect.succeed({ username, permissionSetLicense });
};

const attributesFrom = (
  record: Record<string, unknown>,
  fallback?: NormalizedLicenseAssignment,
): Effect.Effect<PermissionSetLicenseAssignAttributes, SalesforceApiError> => {
  const id = stringField(record, "Id");
  const assigneeId = stringField(record, "AssigneeId");
  const permissionSetLicenseId = stringField(record, "PermissionSetLicenseId");
  if (id === undefined || assigneeId === undefined || permissionSetLicenseId === undefined) {
    return Effect.fail(
      new SalesforceApiError({
        message: "PermissionSetLicenseAssign record was missing Id, AssigneeId, or PermissionSetLicenseId.",
        status: 200,
        errorCode: undefined,
        method: "GET",
        path: "/sobjects/PermissionSetLicenseAssign",
      }),
    );
  }
  return Effect.succeed({
    id,
    assigneeId,
    permissionSetLicenseId,
    username: nestedString(record, "Assignee", "Username") ?? fallback?.username ?? "",
    permissionSetLicense:
      nestedString(record, "PermissionSetLicense", "DeveloperName") ?? fallback?.permissionSetLicense ?? "",
  });
};

interface LicenseRef {
  readonly id: string;
  readonly status: string | undefined;
}

const findLicense = (connection: ResolvedConnection, developerName: string) =>
  Effect.gen(function* () {
    const records = yield* queryRecords(
      connection,
      "SELECT Id, DeveloperName, Status FROM PermissionSetLicense " +
        `WHERE DeveloperName = ${soqlString(developerName)}`,
    );
    if (records.length === 0) {
      return undefined;
    }
    if (records.length > 1) {
      return yield* Effect.fail(
        new SalesforceValidationError({
          message: `More than one permission set license matched '${developerName}'.`,
        }),
      );
    }
    const id = stringField(records[0] ?? {}, "Id");
    if (id === undefined) {
      return yield* Effect.fail(
        new SalesforceApiError({
          message: `Permission set license '${developerName}' was returned without an Id.`,
          status: 200,
          errorCode: undefined,
          method: "GET",
          path: "/query",
        }),
      );
    }
    return { id, status: stringField(records[0] ?? {}, "Status") } satisfies LicenseRef;
  });

const findPair = (connection: ResolvedConnection, assigneeId: string, permissionSetLicenseId: string) =>
  Effect.map(
    queryRecords(
      connection,
      `SELECT ${ROW_FIELDS} FROM PermissionSetLicenseAssign ` +
        `WHERE AssigneeId = ${soqlString(assigneeId)} AND PermissionSetLicenseId = ${soqlString(permissionSetLicenseId)}`,
    ),
    (records) => records[0],
  );

const tolerateMissing = <A, R>(effect: Effect.Effect<A, SalesforceValidationError | SalesforceApiError, R>) =>
  effect.pipe(
    Effect.catchTag("SalesforceValidationError", () => Effect.succeed(undefined)),
    Effect.catchTag("SalesforceApiError", (error) => (isNotFound(error) ? Effect.succeed(undefined) : Effect.fail(error))),
  );

const lookupPair = (connection: ResolvedConnection, props: NormalizedLicenseAssignment) =>
  Effect.gen(function* () {
    const user = yield* requireUser(connection, props.username, USER_LINK).pipe(
      Effect.catchTag("SalesforceValidationError", () => Effect.succeed(undefined)),
    );
    const license = yield* findLicense(connection, props.permissionSetLicense);
    if (user === undefined || license === undefined) {
      return undefined;
    }
    return yield* findPair(connection, user.id, license.id);
  });

const fetchRow = (connection: ResolvedConnection, id: string) =>
  request(connection, {
    method: "GET",
    path: sobjectPath(connection.apiVersion, "PermissionSetLicenseAssign", id),
  }).pipe(
    Effect.map((loaded) => {
      if (loaded.body !== null && typeof loaded.body === "object" && !Array.isArray(loaded.body)) {
        return loaded.body as Record<string, unknown>;
      }
      return undefined;
    }),
    Effect.catchTag("SalesforceApiError", (error) =>
      isNotFound(error) ? Effect.succeed(undefined) : Effect.fail(error),
    ),
  );

/**
 * Assigns an existing permission set license to an existing user.
 * `PermissionSetLicenseAssign` has no `update()`, so a new user or license
 * deletes the previous row before creating the new one.
 *
 * Nuke is skipped: an assignment row has no Alchemy ownership tag, and
 * listing them is every license assignment in the org.
 *
 * https://developer.salesforce.com/docs/platform/object-reference/references/standard-objects/object-permissionsetlicenseassign.html
 */
export const PermissionSetLicenseAssignProvider = Provider.succeed(
  PermissionSetLicenseAssign,
  PermissionSetLicenseAssign.Provider.of({
    stables: ["id"],
    nuke: { skip: true },
    diff: (input) =>
      Effect.gen(function* () {
        if (!isResolved(input.news) || input.olds === undefined) {
          return undefined;
        }
        if (
          input.news.username.trim() !== input.olds.username.trim() ||
          input.news.permissionSetLicense.trim() !== input.olds.permissionSetLicense.trim() ||
          targetOrgChanged(input.olds.targetOrg, input.news.targetOrg)
        ) {
          return { action: "replace" as const, deleteFirst: true };
        }
        return undefined;
      }),
    read: (input) =>
      Effect.gen(function* () {
        const connection = yield* connectionFor(input.olds.targetOrg);
        const props = yield* tolerateMissing(normalize(input.olds));
        if (input.output?.id !== undefined) {
          const loaded = yield* fetchRow(connection, input.output.id);
          if (loaded !== undefined) {
            return yield* attributesFrom(loaded, props);
          }
        }
        if (props === undefined) {
          return undefined;
        }
        const existing = yield* lookupPair(connection, props);
        return existing === undefined ? undefined : yield* attributesFrom(existing, props);
      }),
    list: () =>
      Effect.gen(function* () {
        const connection = yield* connectionFor(undefined);
        const records = yield* queryRecords(connection, `SELECT ${ROW_FIELDS} FROM PermissionSetLicenseAssign`);
        return yield* Effect.forEach(records, (record) => attributesFrom(record));
      }),
    reconcile: (input) =>
      Effect.gen(function* () {
        const props = yield* normalize(input.news);
        const connection = yield* connectionFor(input.news.targetOrg);
        const user = yield* requireUser(connection, props.username, USER_LINK);
        const license = yield* findLicense(connection, props.permissionSetLicense);
        if (license === undefined) {
          return yield* Effect.fail(
            new SalesforceValidationError({
              message:
                `No permission set license '${props.permissionSetLicense}' in this org. ` +
                "This provider assigns an existing license and does not create one.",
            }),
          );
        }
        const existing = yield* findPair(connection, user.id, license.id);
        if (existing !== undefined) {
          return yield* attributesFrom(existing, props);
        }
        if (license.status !== "Active") {
          const status = license.status ?? "missing";
          return yield* Effect.fail(
            new SalesforceValidationError({
              message:
                `Permission set license '${props.permissionSetLicense}' has Status '${status}'. ` +
                "Assign an Active license. This provider does not create licenses.",
            }),
          );
        }
        yield* request(connection, {
          method: "POST",
          path: sobjectPath(connection.apiVersion, "PermissionSetLicenseAssign"),
          body: { AssigneeId: user.id, PermissionSetLicenseId: license.id },
        }).pipe(
          Effect.catchTag("SalesforceApiError", (error) =>
            error.errorCode === "DUPLICATE_VALUE" ? Effect.void : Effect.fail(error),
          ),
        );
        const created = yield* findPair(connection, user.id, license.id);
        if (created === undefined) {
          return yield* Effect.fail(
            new SalesforceApiError({
              message:
                `Permission set license '${props.permissionSetLicense}' was not assigned to '${props.username}' after create.`,
              status: 0,
              errorCode: undefined,
              method: "POST",
              path: "/sobjects/PermissionSetLicenseAssign",
            }),
          );
        }
        return yield* attributesFrom(created, props);
      }),
    delete: (input) =>
      Effect.gen(function* () {
        const connection = yield* connectionFor(input.olds.targetOrg);
        const remove = (id: string) =>
          request(connection, {
            method: "DELETE",
            path: sobjectPath(connection.apiVersion, "PermissionSetLicenseAssign", id),
          }).pipe(
            Effect.as("deleted" as const),
            Effect.catchTag("SalesforceApiError", (error) =>
              isNotFound(error) ? Effect.succeed("missing" as const) : Effect.fail(error),
            ),
          );
        if ((yield* remove(input.output.id)) === "deleted") {
          return;
        }
        const props = yield* tolerateMissing(normalize(input.olds));
        if (props === undefined) {
          return;
        }
        const existing = yield* lookupPair(connection, props);
        const fallback = existing === undefined ? undefined : stringField(existing, "Id");
        if (fallback !== undefined && fallback !== input.output.id) {
          yield* remove(fallback);
        }
      }),
  }),
);
