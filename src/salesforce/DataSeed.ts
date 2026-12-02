import { Resource, type Input, type Resource as ResourceInstance } from "alchemy";
import { isResolved } from "alchemy/Diff";
import * as Provider from "alchemy/Provider";
import * as Effect from "effect/Effect";
import { queryRecords, request } from "./api.js";
import { connectionFor, type ResolvedConnection } from "./connection.js";
import { redactApiError, SalesforceApiError, SalesforceValidationError } from "./errors.js";
import { sha256Hex } from "./hash.js";
import { compileRecipe, refKey, SeedRecipeError, type SeedRecipe, type SeedRow } from "./seedRecipe.js";

export interface DataSeedInput {
  readonly targetOrg: Input<string>;
  readonly orgId: Input<string>;
  readonly recipe: SeedRecipe;
  readonly seed?: number;
}
interface Props {
  readonly targetOrg: string;
  readonly orgId: string;
  readonly recipeHash: string;
  readonly seed: number;
}
interface Attributes {
  readonly recipeHash: string;
  readonly seed: number;
  readonly counts: Record<string, number>;
  /** IDs grouped by dependency level, for child-first cleanup. */
  readonly ids: string[][];
}
export type DataSeed = ResourceInstance<"Salesforce.DataSeed", Props, Attributes>;
export const DataSeedResource = Resource<DataSeed>("Salesforce.DataSeed");
const recipes = new Map<string, SeedRow[][]>();
const problems = new Map<string, string>();
const invalid = (message: string) => new SalesforceValidationError({ message });
const declare = (id: string, input: DataSeedInput) =>
  Effect.gen(function* () {
    const seed = input.seed ?? 0;
    // A stack cannot fail with a provider error, so reconcile reports a bad recipe before any request.
    let recipeHash: string;
    try {
      const compiled = compileRecipe(input.recipe, seed);
      recipes.set(compiled.hash, compiled.levels);
      recipeHash = compiled.hash;
    } catch (cause) {
      const problem =
        cause instanceof SeedRecipeError
          ? `Invalid DataSeed recipe. ${cause.message}`
          : "Invalid DataSeed recipe. It could not be compiled.";
      recipeHash = sha256Hex(problem);
      problems.set(recipeHash, problem);
    }
    return yield* DataSeedResource(id, {
      targetOrg: input.targetOrg,
      orgId: input.orgId,
      recipeHash,
      seed,
    });
  });
export const DataSeed = Object.assign(declare, {
  Type: DataSeedResource.Type,
  Provider: DataSeedResource.Provider,
});

const guardedConnection = (props: Props, deleting = false) =>
  Effect.gen(function* () {
    if (!props.targetOrg.trim() || !/^00D[A-Za-z0-9]{12}(?:[A-Za-z0-9]{3})?$/.test(props.orgId)) {
      return yield* Effect.fail(
        invalid("DataSeed requires an explicit target alias and Salesforce organization ID."),
      );
    }
    const connection = yield* connectionFor(props.targetOrg);
    const [org] = yield* queryRecords(
      connection,
      "SELECT Id, IsSandbox, TrialExpirationDate FROM Organization LIMIT 1",
    );
    if (typeof org?.Id !== "string") return yield* Effect.fail(invalid("Missing organization identity."));
    if (org.Id.slice(0, 15) !== props.orgId.slice(0, 15)) {
      if (deleting) return undefined; // Alias now points elsewhere.
      return yield* Effect.fail(invalid("Target organization ID does not match DataSeed."));
    }
    if (
      org.IsSandbox !== true ||
      typeof org.TrialExpirationDate !== "string" ||
      !org.TrialExpirationDate.trim()
    ) {
      return yield* Effect.fail(invalid("DataSeed requires a scratch org with an expiration date."));
    }
    return connection;
  });

const salesforceId = (id: unknown): id is string =>
  typeof id === "string" && /^[a-zA-Z0-9]{15}(?:[a-zA-Z0-9]{3})?$/.test(id);
const collections = (c: ResolvedConnection) => `/services/data/v${c.apiVersion}/composite/sobjects`;
const remove = (c: ResolvedConnection, levels: string[][]) =>
  Effect.gen(function* () {
    for (const level of [...levels].reverse()) {
      for (let i = 0; i < level.length; i += 200) {
        const ids = level.slice(i, i + 200);
        if (!ids.every(salesforceId)) return yield* Effect.fail(invalid("Invalid tracked record ID."));
        const { body } = yield* request(c, {
          method: "DELETE",
          path: `${collections(c)}?ids=${ids.join(",")}&allOrNone=false`,
        });
        if (
          !Array.isArray(body) ||
          body.length !== ids.length ||
          !body.every(
            (row) =>
              row?.success === true ||
              (row?.errors?.length &&
                row.errors.every((e: { statusCode?: string }) =>
                  ["ENTITY_IS_DELETED", "INVALID_CROSS_REFERENCE_KEY"].includes(e.statusCode ?? ""),
                )),
          )
        ) {
          return yield* Effect.fail(invalid("Could not delete all tracked DataSeed records."));
        }
      }
    }
  });

/**
 * Name the error Salesforce gave for the row or graph node it rejected.
 * Rows that only rolled back with it carry no reason of their own.
 */
const rejected = (path: string, entries: unknown) => {
  const errors = (Array.isArray(entries) ? entries : []).flatMap((entry) => {
    const list = entry?.errors ?? entry?.body;
    return Array.isArray(list) ? list : [];
  });
  const text = (value: unknown) => (typeof value === "string" && value ? value : undefined);
  const code = (error: { statusCode?: unknown; errorCode?: unknown }) =>
    text(error?.statusCode) ?? text(error?.errorCode);
  const cause =
    errors.find((e) => !["PROCESSING_HALTED", "ALL_OR_NONE_OPERATION_ROLLED_BACK"].includes(code(e) ?? "")) ??
    errors[0];
  const reason = text(cause?.message);
  return new SalesforceApiError({
    message: cause
      ? `Salesforce rejected the seed (${code(cause) ?? "no status code"})${reason ? `: ${reason}` : "."}`
      : "Salesforce did not confirm the seed and returned no error.",
    status: 200,
    errorCode: cause ? code(cause) : undefined,
    method: "POST",
    path,
  });
};

const resolveFields = (row: SeedRow, references: Map<string, string>) =>
  Object.fromEntries(
    Object.entries(row.fields).map(([name, value]) => [
      name,
      value !== null && typeof value === "object" ? references.get(refKey(value))! : value,
    ]),
  );

const insert = (c: ResolvedConnection, levels: SeedRow[][], ids: string[][]) =>
  Effect.gen(function* () {
    const rows = levels.flat();
    const references = new Map<string, string>();
    // A graph with one root is connected. Independent roots use collections.
    const graphSafe = rows.every((row) =>
      Object.values(row.fields).every((v) => typeof v !== "string" || !v.includes("@{")),
    );
    const types = new Set(rows.map((row) => row.object));
    if (
      rows.length <= 500 &&
      levels.length <= 15 &&
      types.size <= 15 &&
      levels[0]?.length === 1 &&
      graphSafe
    ) {
      const compositeRequest = rows.map((row, index) => {
        const referenceId = `r${index}`;
        const body = resolveFields(row, references);
        references.set(row.key, `@{${referenceId}.id}`);
        return {
          referenceId,
          method: "POST",
          url: `/services/data/v${c.apiVersion}/sobjects/${row.object}`,
          body,
        };
      });
      const path = `/services/data/v${c.apiVersion}/composite/graph`;
      const result = yield* request(c, {
        method: "POST",
        path,
        body: { graphs: [{ graphId: "seed", compositeRequest }] },
      });
      const graph = (
        result.body as {
          graphs?: {
            isSuccessful?: boolean;
            graphResponse?: {
              compositeResponse?: {
                referenceId: string;
                body: { id?: string };
              }[];
            };
          }[];
        }
      )?.graphs?.[0];
      const responses = graph?.graphResponse?.compositeResponse;
      if (!graph?.isSuccessful || !Array.isArray(responses))
        return yield* Effect.fail(rejected(path, responses));
      const byRef = new Map(responses.map((r) => [r.referenceId, r.body?.id]));
      let index = 0;
      for (const level of levels) {
        const batch = level.map(() => byRef.get(`r${index++}`));
        if (!batch.every(salesforceId))
          return yield* Effect.fail(invalid("Missing record IDs in seed graph response."));
        ids.push(batch);
      }
      return;
    }

    for (const level of levels) {
      const tracked: string[] = [];
      ids.push(tracked);
      // Keep each collection homogeneous, including for orgs with mixed-DML restrictions.
      const groups = new Map<string, SeedRow[]>();
      for (const row of level) {
        const group = groups.get(row.object) ?? [];
        group.push(row);
        groups.set(row.object, group);
      }
      for (const group of groups.values()) {
        for (let i = 0; i < group.length; i += 200) {
          const chunk = group.slice(i, i + 200);
          const records = chunk.map((row) => ({
            attributes: { type: row.object },
            ...resolveFields(row, references),
          }));
          const { body } = yield* request(c, {
            method: "POST",
            path: collections(c),
            body: { allOrNone: true, records },
          });
          if (
            !Array.isArray(body) ||
            body.length !== records.length ||
            !body.every((r) => r?.success === true && salesforceId(r.id))
          ) {
            return yield* Effect.fail(rejected(collections(c), body));
          }
          chunk.forEach((row, j) => {
            references.set(row.key, body[j].id);
            tracked.push(body[j].id);
          });
        }
      }
    }
  });

const cleanup = (olds: Props, output: Attributes) =>
  Effect.gen(function* () {
    const connection = yield* guardedConnection(olds, true).pipe(
      Effect.catchTag("SalesforceCliError", (e) =>
        /NamedOrgNotFound|NoAuthInfoFound|org has been deleted|No authorization information found/i.test(
          e.message,
        )
          ? Effect.succeed(undefined)
          : Effect.fail(e),
      ),
      Effect.catchTag("SalesforceApiError", (e) =>
        e.errorCode === "ORG_IS_INACTIVE" ? Effect.succeed(undefined) : Effect.fail(e),
      ),
    );
    if (connection) yield* remove(connection, output.ids);
  });

export const DataSeedProvider = Provider.succeed(
  DataSeedResource,
  DataSeedResource.Provider.of({
    list: () => Effect.succeed([]),
    nuke: { skip: true },
    diff: ({ olds, news }) =>
      Effect.sync(() => {
        if (!olds || !isResolved(news)) return;
        if (
          news.orgId !== olds.orgId ||
          news.targetOrg !== olds.targetOrg ||
          news.recipeHash !== olds.recipeHash ||
          news.seed !== olds.seed
        )
          return { action: "update" as const };
      }),
    reconcile: ({ news, olds, output }) =>
      Effect.gen(function* () {
        const problem = problems.get(news.recipeHash);
        if (problem) return yield* Effect.fail(invalid(problem));
        if (
          output &&
          olds?.targetOrg === news.targetOrg &&
          olds.orgId === news.orgId &&
          output.recipeHash === news.recipeHash &&
          output.seed === news.seed
        )
          return output;
        const levels = recipes.get(news.recipeHash);
        if (!levels) return yield* Effect.fail(invalid("Declare the DataSeed recipe in the current stack."));
        const connection = yield* guardedConnection(news);
        if (!connection) return yield* Effect.fail(invalid("Missing scratch org."));
        if (output && olds) yield* cleanup(olds, output);
        const ids: string[][] = [];
        // Salesforce can quote a rejected value. Field values stay out of errors as they stay out of state.
        const values = levels
          .flat()
          .flatMap((row) => Object.values(row.fields).filter((v): v is string => typeof v === "string"));
        yield* insert(connection, levels, ids).pipe(
          Effect.mapError((error) =>
            error instanceof SalesforceApiError ? redactApiError(error, values) : error,
          ),
          Effect.catch((error) => remove(connection, ids).pipe(Effect.andThen(Effect.fail(error)))),
        );
        const counts: Record<string, number> = Object.create(null);
        for (const row of levels.flat()) counts[row.object] = (counts[row.object] ?? 0) + 1;
        return { recipeHash: news.recipeHash, seed: news.seed, counts, ids };
      }),
    delete: ({ olds, output }) => cleanup(olds, output),
  }),
);
