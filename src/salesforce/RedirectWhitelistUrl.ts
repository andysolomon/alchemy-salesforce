import { Resource, type Resource as ResourceInstance } from "alchemy";
import { isResolved } from "alchemy/Diff";
import * as Provider from "alchemy/Provider";
import * as Effect from "effect/Effect";
import { queryRecords, request, sobjectPath } from "./api.js";
import { connectionFor, targetOrgChanged, type ResolvedConnection } from "./connection.js";
import { isNotFound, SalesforceApiError, SalesforceValidationError } from "./errors.js";
import { soqlString } from "./soql.js";

export interface RedirectWhitelistUrlProps {
  /** sf alias of the org that owns this row. Omit for the default org. */
  readonly targetOrg?: string;
  /**
   * `DeveloperName`. Up to 80 characters: a letter, then letters, digits, and
   * single underscores. This is the API name, not the Alchemy logical id.
   */
  readonly name: string;
  /**
   * `Url`. Object reference formats include `example.com`, `*.example.com`,
   * and `https://example.com`. The host may contain a `*` wildcard. A path is
   * allowed. `^`, `{`, and `}` fail Salesforce's syntax check.
   */
  readonly url: string;
  /** `MasterLabel`. Defaults to `name`. Limit 80 characters. */
  readonly label?: string;
}

export interface RedirectWhitelistUrlAttributes {
  readonly id: string;
  readonly name: string;
  readonly label: string;
  readonly url: string;
}

export type RedirectWhitelistUrl = ResourceInstance<
  "Salesforce.RedirectWhitelistUrl",
  RedirectWhitelistUrlProps,
  RedirectWhitelistUrlAttributes
>;

export const RedirectWhitelistUrl = Resource<RedirectWhitelistUrl>("Salesforce.RedirectWhitelistUrl");

/**
 * Setup's allowlist of URLs for redirects. The Metadata API type has the same
 * name; this resource uses the REST sObject, which supports create, update,
 * delete, and query the way `CorsWhitelistEntry` does.
 *
 * https://developer.salesforce.com/docs/platform/object-reference/references/standard-objects/object-redirectwhitelisturl.html
 */
const SOBJECT = "RedirectWhitelistUrl";
const FIELDS = "Id, DeveloperName, MasterLabel, Url";

const HOST_LABEL = String.raw`(?:\*|[A-Za-z0-9*](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)`;
const HOST = String.raw`${HOST_LABEL}(?:\.${HOST_LABEL})+`;
const REDIRECT_URL = new RegExp(String.raw`^(?:${HOST}|https?://${HOST}(?::\d{1,5})?(?:[/?#][^\s^<>{}|\\]*)?)$`);

interface NormalizedRedirect {
  readonly name: string;
  readonly label: string;
  readonly url: string;
}

const stringField = (record: Record<string, unknown>, key: string): string | undefined => {
  const value = record[key];
  return typeof value === "string" ? value : undefined;
};

const apiError = (message: string, method: string, path: string, status = 0) =>
  new SalesforceApiError({ message, status, errorCode: undefined, method, path });

const requireName = (value: string): Effect.Effect<string, SalesforceValidationError> => {
  const name = value.trim();
  const shape = /^[A-Za-z][A-Za-z0-9_]*$/.test(name) && !name.includes("__") && !name.endsWith("_");
  if (!shape || name.length > 80) {
    return Effect.fail(
      new SalesforceValidationError({
        message:
          `RedirectWhitelistUrl name '${value}' must be a Salesforce developer name of at most 80 characters: ` +
          "start with a letter, and use only letters, numbers, and single underscores.",
      }),
    );
  }
  return Effect.succeed(name);
};

export const normalizeRedirectUrl = (
  props: RedirectWhitelistUrlProps,
): Effect.Effect<NormalizedRedirect, SalesforceValidationError> =>
  Effect.gen(function* () {
    const name = yield* requireName(props.name);
    const url = props.url.trim();
    if (!REDIRECT_URL.test(url) || url.length > 255) {
      return yield* Effect.fail(
        new SalesforceValidationError({
          message:
            `RedirectWhitelistUrl url '${props.url}' must be a trusted URL such as example.com, ` +
            "*.example.com, or https://example.com. The host may include a wildcard. " +
            "malformed^url.example.com and https://{subdomain}.example.com are rejected.",
        }),
      );
    }
    const label = (props.label ?? name).trim();
    if (label.length === 0 || label.length > 80) {
      return yield* Effect.fail(
        new SalesforceValidationError({ message: "RedirectWhitelistUrl label must be 1 to 80 characters." }),
      );
    }
    return { name, label, url };
  });

const attributesFrom = (
  record: Record<string, unknown>,
): Effect.Effect<RedirectWhitelistUrlAttributes, SalesforceApiError> => {
  const id = stringField(record, "Id");
  const name = stringField(record, "DeveloperName");
  const url = stringField(record, "Url");
  if (id === undefined || name === undefined || url === undefined) {
    return Effect.fail(
      apiError(`${SOBJECT} record was missing Id, DeveloperName, or Url.`, "GET", `/sobjects/${SOBJECT}`, 200),
    );
  }
  return Effect.succeed({
    id,
    name,
    label: stringField(record, "MasterLabel") ?? name,
    url,
  });
};

const body = (redirect: NormalizedRedirect): Record<string, unknown> => ({
  DeveloperName: redirect.name,
  MasterLabel: redirect.label,
  Url: redirect.url,
});

const drifted = (record: Record<string, unknown>, redirect: NormalizedRedirect): boolean =>
  stringField(record, "DeveloperName") !== redirect.name ||
  (stringField(record, "MasterLabel") ?? "") !== redirect.label ||
  stringField(record, "Url") !== redirect.url;

const findByName = (connection: ResolvedConnection, name: string) =>
  Effect.gen(function* () {
    const records = yield* queryRecords(
      connection,
      `SELECT ${FIELDS} FROM ${SOBJECT} WHERE DeveloperName = ${soqlString(name)}`,
    );
    if (records.length > 1) {
      return yield* Effect.fail(
        new SalesforceValidationError({
          message: `More than one ${SOBJECT} matches developer name '${name}'.`,
        }),
      );
    }
    return records[0];
  });

const findById = (connection: ResolvedConnection, id: string) =>
  Effect.gen(function* () {
    const result = yield* request(connection, {
      method: "GET",
      path: sobjectPath(connection.apiVersion, SOBJECT, id),
    }).pipe(
      Effect.catchTag("SalesforceApiError", (error) =>
        isNotFound(error) ? Effect.succeed(undefined) : Effect.fail(error),
      ),
    );
    if (result === undefined || result.body === null || typeof result.body !== "object" || Array.isArray(result.body)) {
      return undefined;
    }
    return result.body as Record<string, unknown>;
  });

const locate = (connection: ResolvedConnection, input: { readonly id: string | undefined; readonly name: string }) =>
  Effect.gen(function* () {
    const byId = input.id === undefined ? undefined : yield* findById(connection, input.id);
    return byId ?? (yield* findByName(connection, input.name));
  });

const isDuplicate = (error: SalesforceApiError): boolean =>
  error.errorCode === "DUPLICATE_DEVELOPER_NAME" || error.errorCode === "DUPLICATE_VALUE";

const createdId = (payload: unknown): string | undefined => {
  if (payload !== null && typeof payload === "object" && !Array.isArray(payload)) {
    const id = (payload as Record<string, unknown>).id;
    return typeof id === "string" ? id : undefined;
  }
  return undefined;
};

/**
 * One trusted URL for redirects. An existing row with the same developer name
 * is adopted and patched, including the developer name itself.
 *
 * `list` reads the default org. Nuke is skipped because the rows carry no
 * Alchemy ownership tag.
 */
export const RedirectWhitelistUrlProvider = Provider.succeed(
  RedirectWhitelistUrl,
  RedirectWhitelistUrl.Provider.of({
    stables: ["id"],
    nuke: { skip: true },
    diff: (input) =>
      Effect.gen(function* () {
        if (!isResolved(input.news) || input.olds === undefined) {
          return undefined;
        }
        if (targetOrgChanged(input.olds.targetOrg, input.news.targetOrg)) {
          return { action: "replace" as const, deleteFirst: true };
        }
        return undefined;
      }),
    read: (input) =>
      Effect.gen(function* () {
        const connection = yield* connectionFor(input.olds.targetOrg);
        const record = yield* locate(connection, {
          id: input.output?.id,
          name: input.olds.name.trim(),
        });
        return record === undefined ? undefined : yield* attributesFrom(record);
      }),
    observe: (input) =>
      Effect.gen(function* () {
        const name = input.news?.name;
        if (typeof name !== "string") {
          return undefined;
        }
        const targetOrg = typeof input.news.targetOrg === "string" ? input.news.targetOrg : undefined;
        const connection = yield* connectionFor(targetOrg);
        const record = yield* findByName(connection, name.trim()).pipe(
          Effect.catchTag("SalesforceValidationError", () => Effect.succeed(undefined)),
        );
        return record === undefined ? undefined : yield* attributesFrom(record);
      }),
    list: () =>
      Effect.gen(function* () {
        const connection = yield* connectionFor(undefined);
        const records = yield* queryRecords(connection, `SELECT ${FIELDS} FROM ${SOBJECT}`);
        return yield* Effect.forEach(records, attributesFrom);
      }),
    reconcile: (input) =>
      Effect.gen(function* () {
        const redirect = yield* normalizeRedirectUrl(input.news);
        const connection = yield* connectionFor(input.news.targetOrg);
        let current = yield* locate(connection, { id: input.output?.id, name: redirect.name });
        if (current === undefined) {
          const created = yield* request(connection, {
            method: "POST",
            path: sobjectPath(connection.apiVersion, SOBJECT),
            body: body(redirect),
          }).pipe(
            Effect.catchTag("SalesforceApiError", (error) =>
              isDuplicate(error) ? Effect.succeed(undefined) : Effect.fail(error),
            ),
          );
          const id = created === undefined ? undefined : createdId(created.body);
          current = yield* locate(connection, { id, name: redirect.name });
          if (current === undefined) {
            return yield* Effect.fail(
              apiError(`${SOBJECT} '${redirect.name}' was not found after create.`, "POST", `/sobjects/${SOBJECT}`),
            );
          }
        }
        const id = stringField(current, "Id");
        if (id === undefined) {
          return yield* Effect.fail(
            apiError(`${SOBJECT} '${redirect.name}' has no Id.`, "GET", `/sobjects/${SOBJECT}`),
          );
        }
        if (!drifted(current, redirect)) {
          return yield* attributesFrom(current);
        }
        yield* request(connection, {
          method: "PATCH",
          path: sobjectPath(connection.apiVersion, SOBJECT, id),
          body: body(redirect),
        });
        const reloaded = yield* findById(connection, id);
        if (reloaded === undefined) {
          return yield* Effect.fail(
            apiError(`${SOBJECT} ${id} disappeared after update.`, "GET", `/sobjects/${SOBJECT}/${id}`, 404),
          );
        }
        return yield* attributesFrom(reloaded);
      }),
    delete: (input) =>
      Effect.gen(function* () {
        const connection = yield* connectionFor(input.olds.targetOrg);
        const remove = (id: string) =>
          request(connection, {
            method: "DELETE",
            path: sobjectPath(connection.apiVersion, SOBJECT, id),
          }).pipe(
            Effect.as("deleted" as const),
            Effect.catchTag("SalesforceApiError", (error) =>
              isNotFound(error) ? Effect.succeed("missing" as const) : Effect.fail(error),
            ),
          );
        if ((yield* remove(input.output.id)) === "deleted") {
          return;
        }
        const named = yield* findByName(connection, input.olds.name.trim()).pipe(
          Effect.catchTag("SalesforceValidationError", () => Effect.succeed(undefined)),
        );
        const fallback = named === undefined ? undefined : stringField(named, "Id");
        if (fallback !== undefined && fallback !== input.output.id) {
          yield* remove(fallback);
        }
      }),
  }),
);
