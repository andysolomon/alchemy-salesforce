import { Resource, type Input, type Resource as ResourceInstance } from "alchemy";
import { isResolved } from "alchemy/Diff";
import { isResourceOfType } from "alchemy/Resource";
import * as Provider from "alchemy/Provider";
import * as Effect from "effect/Effect";
import { queryRecords, request } from "./api.js";
import { asRecord } from "./connect.js";
import { connectionFor, targetOrgChanged, type ResolvedConnection } from "./connection.js";
import { redactApiError, redactSensitiveText, SalesforceApiError, SalesforceValidationError } from "./errors.js";
import { sha256Hex } from "./hash.js";
import {
  COLLECTION_MAX_RECORDS,
  compileRecipe,
  type CompiledRecipe,
  type CompiledRecord,
  type InsertRequest,
  type RecipeSource,
  type Scalar,
} from "./recipe.js";
import { soqlString } from "./soql.js";

/**
 * Passed as `targetOrg` when the caller has a ScratchOrg resource.
 * `alias`, `orgId`, `devHub`, and `expirationDate` are that resource's outputs.
 * A non-null `expirationDate` is the scratch-org marker used only when
 * Organization cannot be read. It does not override an Organization row
 * that says the org is not a scratch org.
 */
export interface ScratchOrgTarget {
  readonly alias: Input<string>;
  readonly orgId: Input<string>;
  readonly devHub: Input<string>;
  readonly expirationDate: Input<string | null>;
}

export interface DataSeedInput {
  /**
   * Default org when omitted. A string is an sf alias. A ScratchOrg
   * resource (or the same four fields) selects that org and supplies the
   * scratch-org marker.
   */
  readonly targetOrg?: Input<string> | ScratchOrgTarget;
  /** Object keyed by sObject, or a function of `{ faker, seed, ref, fake }`. */
  readonly recipe: RecipeSource;
  /**
   * Faker seed. `0` is a real seed. The same recipe and seed insert the
   * same values. Relative dates are anchored at 2020-01-01 UTC.
   */
  readonly seed?: number;
}

export interface DataSeedProps {
  readonly targetOrg?: string;
  /** Scratch org id when `targetOrg` is a ScratchOrg output. A new id reseeds. */
  readonly orgId?: string;
  /**
   * ScratchOrg `expirationDate` when the caller passed that resource.
   * Not a record field. Absent unless the target was a ScratchOrg output.
   */
  readonly scratchExpiration?: string | null;
  /** SHA-256 of the expanded recipe. Field values are not stored beside it. */
  readonly recipeHash: string;
  readonly seed: number;
  readonly counts: ReadonlyArray<{ readonly sobject: string; readonly count: number }>;
}

export interface DataSeedAttributes {
  readonly targetOrg: string | null;
  readonly orgId: string | null;
  readonly recipeHash: string;
  readonly seed: number;
  readonly counts: ReadonlyArray<{ readonly sobject: string; readonly count: number }>;
  /**
   * Ids this resource inserted, parents before children.
   * Destroy and reseed delete these rows. Counts alone cannot tell them
   * from records a person created in the org, and sObjects do not share a
   * marker field. Ids are identifiers, not field values.
   */
  readonly recordIds: ReadonlyArray<{ readonly sobject: string; readonly ids: ReadonlyArray<string> }>;
}

export type DataSeed = ResourceInstance<"Salesforce.DataSeed", DataSeedProps, DataSeedAttributes>;

export const DataSeedResource = Resource<DataSeed>("Salesforce.DataSeed");

const plans = new Map<string, CompiledRecipe>();
const recipeErrors = new Map<string, string>();

/** Drop in-memory recipes. Tests call this between cases. */
export const clearDataSeedPlans = (): void => {
  plans.clear();
  recipeErrors.clear();
};

const isScratchTarget = (value: object): value is ScratchOrgTarget =>
  "alias" in value && "orgId" in value && "devHub" in value && "expirationDate" in value;

const splitTarget = (
  target: DataSeedInput["targetOrg"],
): {
  readonly alias: Input<string> | undefined;
  readonly orgId: Input<string> | undefined;
  readonly scratchExpiration: Input<string | null> | undefined;
} => {
  if (target !== undefined && isResourceOfType(target, "Salesforce.ScratchOrg")) {
    const scratch = target as ScratchOrgTarget;
    return { alias: scratch.alias, orgId: scratch.orgId, scratchExpiration: scratch.expirationDate };
  }
  if (
    target !== undefined &&
    typeof target === "object" &&
    target !== null &&
    !Effect.isEffect(target) &&
    isScratchTarget(target)
  ) {
    return { alias: target.alias, orgId: target.orgId, scratchExpiration: target.expirationDate };
  }
  return {
    alias: target as Input<string> | undefined,
    orgId: undefined,
    scratchExpiration: undefined,
  };
};

const declareSeed = (id: string, input: DataSeedInput) =>
  Effect.gen(function* () {
    const requested = input.seed ?? 0;
    const seed =
      typeof requested === "number" &&
      Number.isInteger(requested) &&
      requested >= 0 &&
      requested <= Number.MAX_SAFE_INTEGER
        ? requested
        : 0;
    let compiled: CompiledRecipe | undefined;
    try {
      compiled = compileRecipe(input.recipe, requested);
    } catch (cause) {
      plans.delete(id);
      recipeErrors.set(
        id,
        cause instanceof SalesforceValidationError ? cause.message : "DataSeed recipe could not be compiled.",
      );
    }
    if (compiled !== undefined) {
      recipeErrors.delete(id);
      plans.set(id, compiled);
    }
    const target = splitTarget(input.targetOrg);
    // Compilation failures stay off the Effect error channel so a stack can
    // still type-check. Reconcile reports them before any Salesforce call.
    return yield* DataSeedResource(id, {
      ...(target.alias === undefined ? {} : { targetOrg: target.alias }),
      ...(target.orgId === undefined ? {} : { orgId: target.orgId }),
      ...(target.scratchExpiration === undefined ? {} : { scratchExpiration: target.scratchExpiration }),
      recipeHash: compiled?.hash ?? sha256Hex(recipeErrors.get(id) ?? "invalid"),
      seed,
      counts: compiled?.counts ?? [],
    });
  });

export const DataSeed = Object.assign(declareSeed, {
  Type: DataSeedResource.Type,
  Provider: DataSeedResource.Provider,
});

const ORGANIZATION_SOQL = "SELECT Id, IsSandbox, TrialExpirationDate FROM Organization";
const SOQL_ID_CHUNK = 100;

const aliasOf = (props: { readonly targetOrg?: string }): string | undefined => {
  const alias = props.targetOrg?.trim();
  return alias === undefined || alias.length === 0 ? undefined : alias;
};

const markerOk = (props: { readonly scratchExpiration?: string | null }): boolean =>
  typeof props.scratchExpiration === "string" && props.scratchExpiration.trim().length > 0;

const isApiScratch = (record: Record<string, unknown>): boolean => {
  const trial = record.TrialExpirationDate;
  return record.IsSandbox === true && typeof trial === "string" && trial.trim().length > 0;
};

const describeOrg = (record: Record<string, unknown> | undefined): string => {
  if (record === undefined) {
    return "Organization returned no row";
  }
  const sandbox = record.IsSandbox === true ? "true" : "false";
  const trial = record.TrialExpirationDate;
  const trialText = typeof trial === "string" && trial.trim().length > 0 ? trial : "null";
  return `IsSandbox=${sandbox}, TrialExpirationDate=${trialText}`;
};

const refusal = (record: Record<string, unknown> | undefined): string =>
  "DataSeed refused to write. Seeding is allowed only for a scratch org: " +
  "Organization.IsSandbox must be true and TrialExpirationDate must be set. " +
  `This org is not a scratch org (${describeOrg(record)}). ` +
  "A ScratchOrg expirationDate does not override an Organization row that says otherwise. " +
  "There is no opt-out. No records were written.";

/** The org is gone or the session cannot be used. Not a validation failure from a live org. */
const requestMeansOrgGone = (error: SalesforceApiError): boolean =>
  error.status === 404 ||
  error.status === 401 ||
  error.errorCode === "INVALID_SESSION_ID" ||
  /org has been deleted|inactive org|expired access|invalid_grant/i.test(error.message);

const requirePlan = (id: string) => {
  const plan = plans.get(id);
  if (plan === undefined) {
    return Effect.fail(
      new SalesforceValidationError({
        message:
          "The recipe for this DataSeed is not in this process. Declare it on Salesforce.DataSeed. " +
          "The recipe stays in memory for the apply and is not written to Alchemy state.",
      }),
    );
  }
  return Effect.succeed(plan);
};

const loadOrganization = (connection: ResolvedConnection) =>
  Effect.gen(function* () {
    const records = yield* queryRecords(connection, ORGANIZATION_SOQL);
    return records[0];
  });

/**
 * Prove the target is a scratch org before any write.
 * A successful Organization read that is not a scratch org always fails.
 * The ScratchOrg marker is used only when that read errors.
 */
const assertScratchOrg = (connection: ResolvedConnection, props: DataSeedProps) =>
  Effect.gen(function* () {
    const queried = yield* loadOrganization(connection).pipe(
      Effect.map((record) => ({ kind: "ok" as const, record })),
      Effect.catchTag("SalesforceApiError", (error) => Effect.succeed({ kind: "error" as const, error })),
    );
    if (queried.kind === "ok") {
      if (queried.record !== undefined && isApiScratch(queried.record)) {
        return;
      }
      return yield* Effect.fail(new SalesforceValidationError({ message: refusal(queried.record) }));
    }
    if (markerOk(props)) {
      yield* Effect.logWarning(
        "DataSeed could not read Organization. Continuing because targetOrg is a ScratchOrg " +
          `output with expirationDate set (${queried.error.message}). There is no other opt-out.`,
      );
      return;
    }
    return yield* Effect.fail(
      new SalesforceValidationError({
        message:
          `DataSeed could not read Organization (${queried.error.message}) and this target has no ` +
          "ScratchOrg expirationDate. Pass the ScratchOrg resource as targetOrg when Organization " +
          "is not readable. No records were written.",
      }),
    );
  });

const chunk = <T>(items: ReadonlyArray<T>, size: number): T[][] => {
  const chunks: T[][] = [];
  for (let index = 0; index < items.length; index += size) {
    chunks.push(items.slice(index, index + size));
  }
  return chunks;
};

const recordBody = (
  record: CompiledRecord,
  resolve: ((referenceId: string) => string) | undefined,
): Record<string, Scalar> => {
  const body: Record<string, Scalar> = {};
  for (const [field, value] of Object.entries(record.fields)) {
    if (value !== null) {
      body[field] = value;
    }
  }
  for (const [field, referenceId] of Object.entries(record.refs)) {
    body[field] = resolve === undefined ? `@{${referenceId}.id}` : resolve(referenceId);
  }
  return body;
};

const scrub = <A, E, R>(
  effect: Effect.Effect<A, E, R>,
  secrets: ReadonlyArray<string>,
): Effect.Effect<A, E, R> =>
  effect.pipe(
    Effect.mapError((error) => {
      if (error instanceof SalesforceApiError) {
        return redactApiError(error, secrets) as E;
      }
      if (error instanceof SalesforceValidationError) {
        return new SalesforceValidationError({ message: redactSensitiveText(error.message, secrets) }) as E;
      }
      return error;
    }),
  );

const errorText = (value: unknown): { readonly code: string | undefined; readonly message: string } => {
  const entries = Array.isArray(value) ? value : [value];
  for (const entry of entries) {
    const record = asRecord(entry);
    if (record === undefined) {
      continue;
    }
    const nested = record.errors;
    if (Array.isArray(nested) && nested.length > 0) {
      return errorText(nested[0]);
    }
    const message = typeof record.message === "string" ? record.message : undefined;
    const code =
      typeof record.errorCode === "string"
        ? record.errorCode
        : typeof record.statusCode === "string"
          ? record.statusCode
          : undefined;
    if (message !== undefined || code !== undefined) {
      return { code, message: message ?? code ?? "Salesforce request failed" };
    }
  }
  return { code: undefined, message: "Salesforce request failed" };
};

const apiFailure = (
  message: string,
  method: string,
  path: string,
  status = 200,
): SalesforceApiError =>
  new SalesforceApiError({
    message,
    status,
    errorCode: undefined,
    method,
    path,
  });

const graphPath = (apiVersion: string): string => `/services/data/v${apiVersion}/composite/graph`;

const collectionPath = (apiVersion: string): string => `/services/data/v${apiVersion}/composite/sobjects`;

const idsFromGraph = (
  body: unknown,
  requestBatch: Extract<InsertRequest, { kind: "graph" }>,
  path: string,
): Effect.Effect<ReadonlyMap<string, string>, SalesforceApiError> => {
  const root = asRecord(body);
  const graphs = root === undefined ? undefined : root.graphs;
  if (!Array.isArray(graphs)) {
    return Effect.fail(apiFailure("Composite graph response had no graphs.", "POST", path));
  }
  const ids = new Map<string, string>();
  for (const graph of graphs) {
    const record = asRecord(graph);
    const response = record === undefined ? undefined : asRecord(record.graphResponse);
    const composite = response === undefined ? undefined : response.compositeResponse;
    if (record?.isSuccessful !== true || !Array.isArray(composite)) {
      const failure = errorText(record?.graphResponse ?? record);
      return Effect.fail(
        apiFailure(
          `Composite graph '${typeof record?.graphId === "string" ? record.graphId : "?"}' failed ` +
            `(${failure.code ?? "ERROR"}): ${failure.message}`,
          "POST",
          path,
        ),
      );
    }
    for (const part of composite) {
      const item = asRecord(part);
      const referenceId = item === undefined || typeof item.referenceId !== "string" ? undefined : item.referenceId;
      const payload = item === undefined ? undefined : item.body;
      const created = asRecord(Array.isArray(payload) ? payload[0] : payload);
      const id = created === undefined || typeof created.id !== "string" ? undefined : created.id;
      if (referenceId === undefined || id === undefined || created?.success === false) {
        const failure = errorText(payload);
        return Effect.fail(
          apiFailure(
            `Composite graph subrequest '${referenceId ?? "?"}' failed ` +
              `(${failure.code ?? "ERROR"}): ${failure.message}`,
            "POST",
            path,
          ),
        );
      }
      ids.set(referenceId, id);
    }
  }
  for (const graph of requestBatch.graphs) {
    for (const record of graph.records) {
      if (!ids.has(record.referenceId)) {
        return Effect.fail(apiFailure(`Composite graph omitted id for ${record.sobject}.`, "POST", path));
      }
    }
  }
  return Effect.succeed(ids);
};

const idsFromCollection = (
  body: unknown,
  records: ReadonlyArray<CompiledRecord>,
  path: string,
): Effect.Effect<ReadonlyMap<string, string>, SalesforceApiError> => {
  if (!Array.isArray(body)) {
    return Effect.fail(apiFailure("sObject Collections response was not an array.", "POST", path));
  }
  const ids = new Map<string, string>();
  for (let index = 0; index < records.length; index += 1) {
    const record = records[index];
    const row = asRecord(body[index]);
    const id = row === undefined || typeof row.id !== "string" ? undefined : row.id;
    if (record === undefined || row?.success !== true || id === undefined) {
      const failure = errorText(row);
      return Effect.fail(
        apiFailure(
          `sObject Collections insert failed for ${record?.sobject ?? "record"} ` +
            `(${failure.code ?? "ERROR"}): ${failure.message}`,
          "POST",
          path,
        ),
      );
    }
    ids.set(record.referenceId, id);
  }
  return Effect.succeed(ids);
};

const postRequest = (
  connection: ResolvedConnection,
  batch: InsertRequest,
  resolved: ReadonlyMap<string, string>,
) =>
  Effect.gen(function* () {
    if (batch.kind === "graph") {
      const path = graphPath(connection.apiVersion);
      const body = {
        graphs: batch.graphs.map((graph) => ({
          graphId: graph.graphId,
          compositeRequest: graph.records.map((record) => ({
            method: "POST",
            url: `/services/data/v${connection.apiVersion}/sobjects/${record.sobject}`,
            referenceId: record.referenceId,
            body: recordBody(record, undefined),
          })),
        })),
      };
      const response = yield* request(connection, { method: "POST", path, body });
      return yield* idsFromGraph(response.body, batch, path);
    }
    const path = collectionPath(connection.apiVersion);
    const records: Array<Record<string, unknown>> = [];
    for (const record of batch.records) {
      for (const referenceId of Object.values(record.refs)) {
        if (!resolved.has(referenceId)) {
          return yield* Effect.fail(
            new SalesforceValidationError({
              message: `A reference from ${record.sobject} was not inserted before the record that uses it.`,
            }),
          );
        }
      }
      records.push({
        attributes: { type: record.sobject },
        ...recordBody(record, (referenceId) => resolved.get(referenceId) ?? ""),
      });
    }
    const response = yield* request(connection, {
      method: "POST",
      path,
      body: { allOrNone: true, records },
    });
    return yield* idsFromCollection(response.body, batch.records, path);
  });

const groupIds = (
  records: ReadonlyArray<CompiledRecord>,
  ids: ReadonlyMap<string, string>,
): DataSeedAttributes["recordIds"] => {
  const order: string[] = [];
  const grouped = new Map<string, string[]>();
  for (const record of records) {
    const id = ids.get(record.referenceId);
    if (id === undefined) {
      continue;
    }
    const existing = grouped.get(record.sobject);
    if (existing === undefined) {
      order.push(record.sobject);
      grouped.set(record.sobject, [id]);
    } else {
      existing.push(id);
    }
  }
  return order.map((sobject) => ({ sobject, ids: grouped.get(sobject) ?? [] }));
};

const insertAll = (connection: ResolvedConnection, compiled: CompiledRecipe) =>
  Effect.gen(function* () {
    const resolved = new Map<string, string>();
    const inserted: Array<{ readonly sobject: string; readonly id: string }> = [];
    const byReference = new Map(compiled.records.map((record) => [record.referenceId, record]));
    yield* Effect.gen(function* () {
      for (const batch of compiled.requests) {
        const ids = yield* postRequest(connection, batch, resolved);
        for (const [referenceId, id] of ids) {
          resolved.set(referenceId, id);
          const record = byReference.get(referenceId);
          if (record !== undefined) {
            inserted.push({ sobject: record.sobject, id });
          }
        }
      }
    }).pipe(
      Effect.tapError(() =>
        inserted.length === 0
          ? Effect.void
          : deleteIdGroups(
              connection,
              groupIds(
                inserted.map((row) => ({
                  referenceId: row.id,
                  sobject: row.sobject,
                  fields: {},
                  refs: {},
                })),
                new Map(inserted.map((row) => [row.id, row.id])),
              ),
            ).pipe(Effect.ignore),
      ),
    );
    return groupIds(compiled.records, resolved);
  });

interface DeleteChunkResult {
  readonly gone: boolean;
  readonly dependency: ReadonlyArray<string>;
  readonly failed: ReadonlyArray<string>;
}

const missingRecord = (code: string | undefined, message: string): boolean =>
  code === "NOT_FOUND" ||
  code === "ENTITY_IS_DELETED" ||
  code === "INVALID_CROSS_REFERENCE_KEY" ||
  /entity is deleted|not found/i.test(message);

const dependencyError = (code: string | undefined, message: string): boolean =>
  code === "DELETE_FAILED" ||
  code === "DEPENDENCY_EXISTS" ||
  /dependent|associated with|children exist/i.test(message);

const deleteChunk = (connection: ResolvedConnection, ids: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    if (ids.length === 0) {
      return { gone: false, dependency: [], failed: [] };
    }
    const params = new URLSearchParams({ ids: ids.join(","), allOrNone: "false" });
    const path = `${collectionPath(connection.apiVersion)}?${params.toString()}`;
    const response = yield* request(connection, { method: "DELETE", path }).pipe(
      Effect.map((result) => ({ kind: "ok" as const, body: result.body })),
      Effect.catchTag("SalesforceApiError", (error) =>
        requestMeansOrgGone(error)
          ? Effect.succeed({ kind: "gone" as const, body: undefined })
          : Effect.fail(error),
      ),
    );
    if (response.kind === "gone") {
      return { gone: true, dependency: [], failed: [] };
    }
    if (!Array.isArray(response.body)) {
      return yield* Effect.fail(apiFailure("sObject Collections delete response was not an array.", "DELETE", path));
    }
    const dependency: string[] = [];
    const failed: string[] = [];
    for (let index = 0; index < ids.length; index += 1) {
      const id = ids[index];
      const row = asRecord(response.body[index]);
      if (id === undefined || row?.success === true) {
        continue;
      }
      const failure = errorText(row);
      if (missingRecord(failure.code, failure.message)) {
        continue;
      }
      if (dependencyError(failure.code, failure.message)) {
        dependency.push(id);
      } else {
        failed.push(id);
      }
    }
    return { gone: false, dependency, failed };
  });

const deleteIdList = (connection: ResolvedConnection, ids: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    for (const part of chunk(ids, COLLECTION_MAX_RECORDS)) {
      const outcome = yield* deleteChunk(connection, part);
      if (outcome.gone) {
        return "gone";
      }
      if (outcome.failed.length > 0) {
        return yield* Effect.fail(
          apiFailure(
            `Could not delete ${outcome.failed.length} seeded record(s).`,
            "DELETE",
            collectionPath(connection.apiVersion),
          ),
        );
      }
      for (const id of outcome.dependency) {
        const single = yield* deleteChunk(connection, [id]);
        if (single.gone) {
          return "gone";
        }
        if (single.dependency.length > 0 || single.failed.length > 0) {
          return yield* Effect.fail(
            apiFailure(
              `Could not delete seeded record ${id}. Another record still references it.`,
              "DELETE",
              collectionPath(connection.apiVersion),
            ),
          );
        }
      }
    }
    return "ok";
  });

const deleteIdGroups = (connection: ResolvedConnection, groups: DataSeedAttributes["recordIds"]) =>
  Effect.gen(function* () {
    for (const group of [...groups].reverse()) {
      const outcome = yield* deleteIdList(connection, [...group.ids].reverse());
      if (outcome === "gone") {
        return;
      }
    }
  });

const allPresent = (connection: ResolvedConnection, groups: DataSeedAttributes["recordIds"]) =>
  Effect.gen(function* () {
    for (const group of groups) {
      if (!/^[A-Za-z][A-Za-z0-9_]*$/.test(group.sobject)) {
        return false;
      }
      for (const ids of chunk(group.ids, SOQL_ID_CHUNK)) {
        if (ids.length === 0) {
          continue;
        }
        const soql = `SELECT Id FROM ${group.sobject} WHERE Id IN (${ids.map((id) => soqlString(id)).join(",")})`;
        const records = yield* queryRecords(connection, soql);
        if (records.length !== ids.length) {
          return false;
        }
      }
    }
    return true;
  });

const attributesFrom = (
  props: DataSeedProps,
  recordIds: DataSeedAttributes["recordIds"],
): DataSeedAttributes => ({
  targetOrg: props.targetOrg ?? null,
  orgId: props.orgId ?? null,
  recipeHash: props.recipeHash,
  seed: props.seed,
  counts: props.counts,
  recordIds,
});

const countsEqual = (
  left: DataSeedProps["counts"],
  right: DataSeedProps["counts"],
): boolean =>
  left.length === right.length &&
  left.every((entry, index) => entry.sobject === right[index]?.sobject && entry.count === right[index]?.count);

const sameRecipe = (olds: DataSeedProps, news: DataSeedProps): boolean =>
  olds.recipeHash === news.recipeHash && olds.seed === news.seed && countsEqual(olds.counts, news.counts);

/**
 * Seed records into a scratch org.
 *
 * Create inserts the recipe. An unchanged recipe hash and seed plan as a
 * no-op. A changed hash or seed deletes the tracked ids, then inserts again.
 * Delete removes the tracked ids and tolerates an org that is already gone.
 *
 * State stores the hash, seed, per-sObject counts, tracked ids, the alias,
 * and (when passed) the scratch org id and expiration marker. It does not
 * store field values. The hash is a SHA-256 of those values, so do not
 * publish state files.
 *
 * `list` is empty and nuke is skipped. A seed has no ownership tag on the
 * rows beyond the ids in this stack's state, and nuke must not delete every
 * Account in an org.
 */
export const DataSeedProvider = Provider.succeed(
  DataSeedResource,
  DataSeedResource.Provider.of({
    stables: ["targetOrg", "orgId"],
    nuke: { skip: true },
    diff: (input) =>
      Effect.gen(function* () {
        if (!isResolved(input.news) || input.olds === undefined) {
          return undefined;
        }
        if (
          targetOrgChanged(input.olds.targetOrg, input.news.targetOrg) ||
          (input.olds.orgId ?? null) !== (input.news.orgId ?? null)
        ) {
          return { action: "replace" as const, deleteFirst: true };
        }
        if (sameRecipe(input.olds, input.news)) {
          return { action: "noop" as const };
        }
        return { action: "update" as const, stables: ["targetOrg", "orgId"] };
      }),
    read: (input) =>
      Effect.gen(function* () {
        if (input.output === undefined) {
          return undefined;
        }
        const connection = yield* connectionFor(aliasOf(input.olds)).pipe(
          Effect.catchTag("SalesforceAuthError", () => Effect.succeed(undefined)),
          Effect.catchTag("SalesforceCliError", () => Effect.succeed(undefined)),
        );
        if (connection === undefined) {
          return undefined;
        }
        const alive = yield* allPresent(connection, input.output.recordIds).pipe(
          Effect.catchTag("SalesforceApiError", (error) =>
            requestMeansOrgGone(error) ? Effect.succeed(false) : Effect.fail(error),
          ),
        );
        if (!alive) {
          return undefined;
        }
        return attributesFrom(input.olds, input.output.recordIds);
      }),
    observe: () => Effect.succeed(undefined),
    list: () => Effect.succeed([]),
    reconcile: (input) =>
      Effect.gen(function* () {
        const earlier = recipeErrors.get(input.id);
        if (earlier !== undefined) {
          return yield* Effect.fail(new SalesforceValidationError({ message: earlier }));
        }
        const plan = yield* requirePlan(input.id);
        const connection = yield* connectionFor(aliasOf(input.news));
        yield* assertScratchOrg(connection, input.news);
        const previous = input.output;
        if (
          previous !== undefined &&
          previous.recipeHash === input.news.recipeHash &&
          previous.seed === input.news.seed &&
          (previous.orgId ?? null) === (input.news.orgId ?? null)
        ) {
          const alive = yield* allPresent(connection, previous.recordIds).pipe(
            Effect.catchTag("SalesforceApiError", (error) =>
              requestMeansOrgGone(error) ? Effect.succeed(false) : Effect.fail(error),
            ),
          );
          if (alive) {
            return attributesFrom(input.news, previous.recordIds);
          }
        }
        return yield* scrub(
          Effect.gen(function* () {
            if (previous !== undefined && previous.recordIds.some((group) => group.ids.length > 0)) {
              yield* deleteIdGroups(connection, previous.recordIds);
            }
            const total = plan.records.length;
            const sobjects = plan.counts.map((entry) => entry.sobject).join(", ");
            yield* Effect.logInfo(
              `Seeding ${total} record(s) (${sobjects}) into ${aliasOf(input.news) ?? "the default org"}.`,
            );
            const recordIds = yield* insertAll(connection, plan);
            return attributesFrom(input.news, recordIds);
          }),
          plan.sensitive,
        );
      }),
    delete: (input) =>
      Effect.gen(function* () {
        const connection = yield* connectionFor(aliasOf(input.olds)).pipe(
          Effect.catchTag("SalesforceAuthError", () => Effect.succeed(undefined)),
          Effect.catchTag("SalesforceCliError", () => Effect.succeed(undefined)),
        );
        if (connection === undefined) {
          return;
        }
        const queried = yield* loadOrganization(connection).pipe(
          Effect.map((record) => ({ kind: "record" as const, record })),
          Effect.catchTag("SalesforceApiError", (error) =>
            requestMeansOrgGone(error)
              ? Effect.succeed({ kind: "gone" as const })
              : Effect.fail(error),
          ),
        );
        if (queried.kind === "gone") {
          return;
        }
        if (queried.record === undefined || !isApiScratch(queried.record)) {
          return yield* Effect.fail(new SalesforceValidationError({ message: refusal(queried.record) }));
        }
        yield* deleteIdGroups(connection, input.output.recordIds).pipe(
          Effect.catchTag("SalesforceApiError", (error) =>
            requestMeansOrgGone(error) ? Effect.void : Effect.fail(error),
          ),
        );
        plans.delete(input.id);
      }),
  }),
);

export type { RecipeSource };
