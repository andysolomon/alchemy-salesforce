import { Resource, type Resource as ResourceInstance } from "alchemy";
import { isResolved } from "alchemy/Diff";
import * as Provider from "alchemy/Provider";
import * as Effect from "effect/Effect";
import { queryRecords, request, sobjectPath } from "./api.js";
import { connectionFor, targetOrgChanged, type ResolvedConnection } from "./connection.js";
import { isNotFound, SalesforceApiError, SalesforceValidationError } from "./errors.js";
import { soqlString } from "./soql.js";

/**
 * `Context` restricted picklist on `IframeWhiteListUrl`, taken from the API 68
 * describe. The published object reference still lists
 * `DisclosureAndComplianceHubConnector` and omits `LightningOut` and `UIEmbedding`.
 *
 * https://developer.salesforce.com/docs/platform/object-reference/references/standard-objects/object-iframewhitelisturl.html
 */
export const IFRAME_CONTEXTS = [
  "DCH_ADDIN_APP",
  "LightningOut",
  "Surveys",
  "UIEmbedding",
  "VisualforcePages",
] as const;

export type IframeContext = (typeof IFRAME_CONTEXTS)[number];

export interface IframeWhiteListUrlProps {
  /** sf alias of the org that owns this row. Omit for the default org. */
  readonly targetOrg?: string;
  /**
   * `Url`. The unique domain allowed to frame Salesforce content.
   * Object reference formats: `example.com`, `*example.com`, and `https://example.com`.
   * A `*.example.com` wildcard host is accepted as well. A trailing slash is removed.
   */
  readonly url: string;
  /**
   * `Context`. Required so a deploy does not leave Salesforce's create default implicit.
   */
  readonly context: IframeContext;
}

export interface IframeWhiteListUrlAttributes {
  readonly id: string;
  readonly url: string;
  readonly context: IframeContext;
}

export type IframeWhiteListUrl = ResourceInstance<
  "Salesforce.IframeWhiteListUrl",
  IframeWhiteListUrlProps,
  IframeWhiteListUrlAttributes
>;

export const IframeWhiteListUrl = Resource<IframeWhiteListUrl>("Salesforce.IframeWhiteListUrl");

/**
 * Setup's trusted domains for inline frames. Metadata `IframeWhiteListUrlSettings`
 * is an org-wide bundle, so this resource uses the `IframeWhiteListUrl` sObject,
 * the same REST shape as `CorsWhitelistEntry` and `CspTrustedSite`.
 */
const SOBJECT = "IframeWhiteListUrl";
const FIELDS = "Id, Url, Context";

const HOST_LABEL = String.raw`(?:\*|[A-Za-z0-9*](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)`;
const HOST = String.raw`${HOST_LABEL}(?:\.${HOST_LABEL})+`;
const IFRAME_URL = new RegExp(String.raw`^(?:${HOST}|https://${HOST})$`);

interface NormalizedIframe {
  readonly url: string;
  readonly context: IframeContext;
}

const isContext = (value: string): value is IframeContext =>
  (IFRAME_CONTEXTS as ReadonlyArray<string>).includes(value);

const stringField = (record: Record<string, unknown>, key: string): string | undefined => {
  const value = record[key];
  return typeof value === "string" ? value : undefined;
};

const apiError = (message: string, method: string, path: string, status = 0) =>
  new SalesforceApiError({ message, status, errorCode: undefined, method, path });

const canonicalIframeUrl = (raw: string): string | undefined => {
  const trimmed = raw.trim();
  const stripped = trimmed.replace(/\/+$/, "");
  const url = IFRAME_URL.test(trimmed) ? trimmed : stripped;
  if (!IFRAME_URL.test(url) || url.length > 255) {
    return undefined;
  }
  return url;
};

export const normalizeIframeUrl = (
  props: IframeWhiteListUrlProps,
): Effect.Effect<NormalizedIframe, SalesforceValidationError> => {
  const url = canonicalIframeUrl(props.url);
  if (url === undefined) {
    return Effect.fail(
      new SalesforceValidationError({
        message:
          `IframeWhiteListUrl url '${props.url}' must be a domain such as example.com, ` +
          "*example.com, *.example.com, or https://example.com. Salesforce stores a domain, not a path.",
      }),
    );
  }
  if (!isContext(props.context)) {
    return Effect.fail(
      new SalesforceValidationError({
        message:
          `IframeWhiteListUrl context '${String(props.context)}' is not one of ${IFRAME_CONTEXTS.join(", ")}.`,
      }),
    );
  }
  return Effect.succeed({ url, context: props.context });
};

const attributesFrom = (
  record: Record<string, unknown>,
): Effect.Effect<IframeWhiteListUrlAttributes, SalesforceApiError> => {
  const id = stringField(record, "Id");
  const url = stringField(record, "Url");
  const context = stringField(record, "Context");
  if (id === undefined || url === undefined || context === undefined) {
    return Effect.fail(
      apiError(`${SOBJECT} record was missing Id, Url, or Context.`, "GET", `/sobjects/${SOBJECT}`, 200),
    );
  }
  if (!isContext(context)) {
    return Effect.fail(
      apiError(
        `${SOBJECT} ${id} returned unsupported Context '${context}'.`,
        "GET",
        `/sobjects/${SOBJECT}/${id}`,
        200,
      ),
    );
  }
  return Effect.succeed({ id, url, context });
};

const body = (iframe: NormalizedIframe): Record<string, unknown> => ({
  Url: iframe.url,
  Context: iframe.context,
});

const drifted = (record: Record<string, unknown>, iframe: NormalizedIframe): boolean =>
  stringField(record, "Url") !== iframe.url || stringField(record, "Context") !== iframe.context;

const findByUrl = (connection: ResolvedConnection, url: string) =>
  Effect.gen(function* () {
    const records = yield* queryRecords(
      connection,
      `SELECT ${FIELDS} FROM ${SOBJECT} WHERE Url = ${soqlString(url)}`,
    );
    if (records.length > 1) {
      return yield* Effect.fail(
        new SalesforceValidationError({
          message:
            `More than one ${SOBJECT} matches '${url}'. Url is the unique domain, so this row cannot be updated safely.`,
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

const locate = (
  connection: ResolvedConnection,
  input: { readonly id: string | undefined; readonly url: string | undefined },
) =>
  Effect.gen(function* () {
    const byId = input.id === undefined ? undefined : yield* findById(connection, input.id);
    if (byId !== undefined) {
      return byId;
    }
    return input.url === undefined ? undefined : yield* findByUrl(connection, input.url);
  });

const isDuplicate = (error: SalesforceApiError): boolean =>
  error.errorCode === "DUPLICATE_VALUE" || error.errorCode === "DUPLICATE_DEVELOPER_NAME";

const createdId = (payload: unknown): string | undefined => {
  if (payload !== null && typeof payload === "object" && !Array.isArray(payload)) {
    const id = (payload as Record<string, unknown>).id;
    return typeof id === "string" ? id : undefined;
  }
  return undefined;
};

/**
 * One trusted domain for inline frames. An existing row with the same `Url`
 * is adopted and patched. `Url` is the natural key; `Context` is updated in place.
 *
 * `list` reads the default org. Nuke is skipped because the rows carry no
 * Alchemy ownership tag.
 */
export const IframeWhiteListUrlProvider = Provider.succeed(
  IframeWhiteListUrl,
  IframeWhiteListUrl.Provider.of({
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
          url: canonicalIframeUrl(input.olds.url),
        });
        return record === undefined ? undefined : yield* attributesFrom(record);
      }),
    observe: (input) =>
      Effect.gen(function* () {
        const url = input.news?.url;
        if (typeof url !== "string") {
          return undefined;
        }
        const normalized = canonicalIframeUrl(url);
        if (normalized === undefined) {
          return undefined;
        }
        const targetOrg = typeof input.news.targetOrg === "string" ? input.news.targetOrg : undefined;
        const connection = yield* connectionFor(targetOrg);
        const record = yield* findByUrl(connection, normalized);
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
        const iframe = yield* normalizeIframeUrl(input.news);
        const connection = yield* connectionFor(input.news.targetOrg);
        let current = yield* locate(connection, { id: input.output?.id, url: iframe.url });
        if (current === undefined) {
          const created = yield* request(connection, {
            method: "POST",
            path: sobjectPath(connection.apiVersion, SOBJECT),
            body: body(iframe),
          }).pipe(
            Effect.catchTag("SalesforceApiError", (error) =>
              isDuplicate(error) ? Effect.succeed(undefined) : Effect.fail(error),
            ),
          );
          const id = created === undefined ? undefined : createdId(created.body);
          current = yield* locate(connection, { id, url: iframe.url });
          if (current === undefined) {
            return yield* Effect.fail(
              apiError(`${SOBJECT} '${iframe.url}' was not found after create.`, "POST", `/sobjects/${SOBJECT}`),
            );
          }
        }
        const id = stringField(current, "Id");
        if (id === undefined) {
          return yield* Effect.fail(apiError(`${SOBJECT} '${iframe.url}' has no Id.`, "GET", `/sobjects/${SOBJECT}`));
        }
        if (!drifted(current, iframe)) {
          return yield* attributesFrom(current);
        }
        yield* request(connection, {
          method: "PATCH",
          path: sobjectPath(connection.apiVersion, SOBJECT, id),
          body: body(iframe),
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
        const normalized = canonicalIframeUrl(input.olds.url);
        if (normalized === undefined) {
          return;
        }
        const named = yield* findByUrl(connection, normalized).pipe(
          Effect.catchTag("SalesforceValidationError", () => Effect.succeed(undefined)),
        );
        const fallback = named === undefined ? undefined : stringField(named, "Id");
        if (fallback !== undefined && fallback !== input.output.id) {
          yield* remove(fallback);
        }
      }),
  }),
);
