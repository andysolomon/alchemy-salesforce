import { Faker, en } from "@faker-js/faker";
import { SalesforceValidationError } from "./errors.js";
import { sha256Hex } from "./hash.js";

/**
 * Composite Graph limits for one payload.
 * https://developer.salesforce.com/docs/atlas.en-us.api_rest.meta/api_rest/resources_composite_graph_limits.htm
 *
 * "Different nodes" counts sObject types here, because every subrequest is a
 * POST against the same API version.
 */
export const GRAPH_MAX_GRAPHS = 75;
export const GRAPH_MAX_NODES = 500;
export const GRAPH_MAX_DEPTH = 15;
export const GRAPH_MAX_DISTINCT_TYPES = 15;

/** sObject Collections create and delete accept at most 200 records. */
export const COLLECTION_MAX_RECORDS = 200;

/** One DataSeed resource. Keeps a single apply inside a predictable bound. */
export const MAX_RECIPE_RECORDS = 10_000;

/**
 * Relative faker dates (`date.soon`, `date.future`, `date.past`, `date.recent`)
 * are computed from this instant, not from the clock. The same seed then
 * produces the same dates on every machine.
 */
const FAKER_REF_DATE = new Date("2020-01-01T00:00:00.000Z");

const SOBJECT_NAME = /^[A-Za-z][A-Za-z0-9_]*$/;
const FAKER_PATH = /^[A-Za-z][A-Za-z0-9]*(\.[A-Za-z][A-Za-z0-9]*)+$/;
const BLOCKED_PATH = new Set(["constructor", "prototype", "__proto__"]);

export type Scalar = string | number | boolean | null;

export interface FieldRef {
  readonly kind: "ref";
  readonly sobject: string;
  /** When set, that record. When omitted, the same index, or modulo the parent count. */
  readonly index?: number;
  /** Symbolic name of one record in `sobject`. */
  readonly name?: string;
}

export interface FakerField {
  readonly kind: "faker";
  /** Dotted faker method, for example `company.name` or `date.soon`. */
  readonly path: string;
  readonly args?: Readonly<Record<string, string | number | boolean>>;
}

export interface FieldTools {
  readonly faker: Faker;
  readonly seed: number;
}

export type FieldResult = Scalar | Date | FieldRef | FakerField;

export type FieldFunction = (index: number, tools: FieldTools) => FieldResult;

export type FieldValue = FieldResult | FieldFunction;

export interface RecordRecipe {
  /** Symbolic name used by `ref(sobject, name)`. Not sent to Salesforce. */
  readonly name?: string;
  readonly fields: Readonly<Record<string, FieldValue>>;
}

export interface SObjectRecipe {
  /** How many records to build from `fields`. Do not set this together with `records`. */
  readonly count?: number;
  readonly fields?: Readonly<Record<string, FieldValue>>;
  readonly records?: ReadonlyArray<RecordRecipe>;
}

/**
 * sObject API name to the rows to insert. References are ordered
 * automatically, so declaration order does not have to be parent-before-child.
 */
export type Recipe = Readonly<Record<string, SObjectRecipe>>;

export interface RecipeTools {
  readonly faker: Faker;
  readonly seed: number;
  readonly ref: typeof ref;
  readonly fake: typeof fake;
}

export type RecipeSource = Recipe | ((tools: RecipeTools) => Recipe);

/**
 * Reference another record in this recipe.
 *
 * `ref("Account")` uses the same index when the counts match, otherwise
 * `index % accountCount`. `ref("Account", 0)` pins an index.
 * `ref("Account", "acme")` pins a record `name`.
 */
export const ref = (sobject: string, index?: number | string): FieldRef => {
  if (typeof index === "number") {
    return { kind: "ref", sobject, index };
  }
  if (typeof index === "string") {
    return { kind: "ref", sobject, name: index };
  }
  return { kind: "ref", sobject };
};

/**
 * A deterministic faker value. Evaluated with the resource `seed` and a
 * fixed reference date of 2020-01-01 UTC. `fake("date.soon", { days: 30 })`
 * becomes a `YYYY-MM-DD` string.
 *
 * Field names are filled in sorted order, after any recipe function runs.
 */
export const fake = (
  path: string,
  args?: Readonly<Record<string, string | number | boolean>>,
): FakerField => ({
  kind: "faker",
  path,
  ...(args === undefined ? {} : { args }),
});

/** Marks a recipe object. Useful when the object is built before `DataSeed`. */
export const recipe = (value: Recipe): Recipe => value;

export interface CompiledRecord {
  readonly referenceId: string;
  readonly sobject: string;
  readonly fields: Readonly<Record<string, Scalar>>;
  readonly refs: Readonly<Record<string, string>>;
}

export type InsertRequest =
  | {
      readonly kind: "graph";
      readonly graphs: ReadonlyArray<{
        readonly graphId: string;
        readonly records: ReadonlyArray<CompiledRecord>;
      }>;
    }
  | {
      readonly kind: "collection";
      readonly records: ReadonlyArray<CompiledRecord>;
    };

export interface CompiledRecipe {
  readonly hash: string;
  readonly counts: ReadonlyArray<{ readonly sobject: string; readonly count: number }>;
  /** Insert order: referenced records come first. */
  readonly records: ReadonlyArray<CompiledRecord>;
  readonly requests: ReadonlyArray<InsertRequest>;
  /** String field values. Used only to scrub API errors. Never written to state. */
  readonly sensitive: ReadonlyArray<string>;
}

function invalid(message: string): never {
  throw new SalesforceValidationError({ message });
}

const isFieldRef = (value: unknown): value is FieldRef =>
  value !== null && typeof value === "object" && (value as FieldRef).kind === "ref";

const isFakerField = (value: unknown): value is FakerField =>
  value !== null && typeof value === "object" && (value as FakerField).kind === "faker";

const formatDate = (date: Date): string => {
  if (Number.isNaN(date.getTime())) {
    invalid("A field function returned an invalid Date.");
  }
  const year = date.getUTCFullYear();
  const month = String(date.getUTCMonth() + 1).padStart(2, "0");
  const day = String(date.getUTCDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
};

const requireName = (value: string, label: string): string => {
  const name = value.trim();
  if (!SOBJECT_NAME.test(name) || name.length > 80 || BLOCKED_PATH.has(name)) {
    invalid(
      `${label} '${value}' must be a Salesforce API name: a letter, then letters, ` +
        "digits, or underscores, at most 80 characters.",
    );
  }
  return name;
};

const canonicalJson = (value: unknown): string => {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((entry) => canonicalJson(entry)).join(",")}]`;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(",")}}`;
};

interface Draft {
  readonly referenceId: string;
  readonly sobject: string;
  readonly name: string | undefined;
  readonly index: number;
  readonly order: number;
  fields: Record<string, Scalar>;
  refs: Record<string, string>;
  readonly pendingRefs: Record<string, FieldRef>;
}

const expandRows = (
  sobject: string,
  spec: SObjectRecipe,
): Array<{ readonly index: number; readonly name?: string; readonly fields: Readonly<Record<string, FieldValue>> }> => {
  if (spec.count !== undefined && spec.records !== undefined) {
    invalid(`Recipe for ${sobject} sets both count and records. Use one.`);
  }
  if (spec.records !== undefined) {
    return spec.records.map((record, index) => ({
      index,
      ...(record.name === undefined ? {} : { name: record.name }),
      fields: record.fields,
    }));
  }
  const count = spec.count;
  const fields = spec.fields;
  if (count === undefined || fields === undefined) {
    invalid(`Recipe for ${sobject} needs count and fields, or a records array.`);
  }
  if (!Number.isInteger(count) || count < 1 || count > MAX_RECIPE_RECORDS) {
    invalid(`Recipe for ${sobject} count must be a whole number from 1 to ${MAX_RECIPE_RECORDS}.`);
  }
  return Array.from({ length: count }, (_, index) => ({ index, fields }));
};

/**
 * Expand a recipe into ordered insert requests.
 *
 * `fake()` and field functions run on one faker instance seeded with `seed`,
 * with relative dates anchored at 2020-01-01 UTC. The hash covers the
 * expanded field values so a faker upgrade that changes output reseeds.
 * Callers store the hash, not the values.
 */
export const compileRecipe = (source: RecipeSource, seed: number): CompiledRecipe => {
  if (!Number.isInteger(seed) || seed < 0 || seed > Number.MAX_SAFE_INTEGER) {
    invalid("DataSeed seed must be a whole number from 0 to Number.MAX_SAFE_INTEGER.");
  }
  const faker = new Faker({ locale: en });
  faker.seed(seed);
  faker.setDefaultRefDate(FAKER_REF_DATE);
  const tools: FieldTools = { faker, seed };
  const value = typeof source === "function" ? source({ faker, seed, ref, fake }) : source;
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    invalid("DataSeed recipe must be an object keyed by sObject API name, or a function that returns one.");
  }
  const entries = Object.entries(value);
  if (entries.length === 0) {
    invalid("DataSeed recipe has no sObjects.");
  }

  const invoke = (spec: FakerField): unknown => {
    if (!FAKER_PATH.test(spec.path) || spec.path.split(".").some((part) => BLOCKED_PATH.has(part))) {
      invalid(`fake('${spec.path}') is not a faker method path like 'company.name'.`);
    }
    if (spec.args !== undefined) {
      for (const [key, arg] of Object.entries(spec.args)) {
        if (typeof arg !== "string" && typeof arg !== "number" && typeof arg !== "boolean") {
          invalid(`fake('${spec.path}') argument '${key}' must be a string, number, or boolean.`);
        }
        if (typeof arg === "number" && !Number.isFinite(arg)) {
          invalid(`fake('${spec.path}') argument '${key}' must be a finite number.`);
        }
      }
    }
    let owner: unknown = faker;
    let current: unknown = faker;
    for (const part of spec.path.split(".")) {
      if (current === null || (typeof current !== "object" && typeof current !== "function")) {
        invalid(`fake('${spec.path}') does not exist on faker.`);
      }
      owner = current;
      const record = current as Record<string, unknown>;
      if (!(part in record) || record[part] === undefined) {
        invalid(`fake('${spec.path}') does not exist on faker.`);
      }
      current = record[part];
    }
    if (typeof current !== "function") {
      invalid(`fake('${spec.path}') is not a faker method.`);
    }
    const method = current as (this: unknown, args?: FakerField["args"]) => unknown;
    return spec.args === undefined ? method.call(owner) : method.call(owner, spec.args);
  };

  const coerce = (produced: unknown, label: string): Scalar => {
    if (produced === null || typeof produced === "string" || typeof produced === "boolean") {
      return produced;
    }
    if (typeof produced === "number") {
      if (!Number.isFinite(produced)) {
        invalid(`${label} returned a non-finite number.`);
      }
      return produced;
    }
    if (produced instanceof Date) {
      return formatDate(produced);
    }
    if (typeof produced === "bigint") {
      return produced.toString();
    }
    invalid(
      `${label} returned ${produced === undefined ? "undefined" : typeof produced}. ` +
        "Return a string, number, boolean, null, Date, ref(), or fake().",
    );
  };

  const evaluate = (field: FieldValue, index: number, label: string): Scalar | FieldRef => {
    if (typeof field === "function") {
      const produced = field(index, tools);
      if (typeof produced === "function") {
        invalid(`${label} returned a function. Return the value instead.`);
      }
      return evaluate(produced, index, label);
    }
    if (field instanceof Date) {
      return formatDate(field);
    }
    if (isFieldRef(field)) {
      return field;
    }
    if (isFakerField(field)) {
      return coerce(invoke(field), `fake('${field.path}')`);
    }
    return coerce(field, label);
  };

  const drafts: Draft[] = [];
  const sensitive: string[] = [];
  const namesBySObject = new Map<string, Set<string>>();
  for (const [rawSobject, spec] of entries) {
    const sobject = requireName(rawSobject, "Recipe sObject");
    if (namesBySObject.has(sobject)) {
      invalid(`Recipe lists ${sobject} more than once.`);
    }
    namesBySObject.set(sobject, new Set());
    const rows = expandRows(sobject, spec);
    if (rows.length === 0) {
      invalid(`Recipe for ${sobject} has no records.`);
    }
    const seenNames = namesBySObject.get(sobject)!;
    for (const row of rows) {
      let name: string | undefined;
      if (row.name !== undefined) {
        name = requireName(row.name, `${sobject} record name`);
        if (seenNames.has(name)) {
          invalid(`Recipe for ${sobject} uses the record name '${name}' more than once.`);
        }
        seenNames.add(name);
      }
      const fields: Record<string, Scalar> = {};
      const pendingRefs: Record<string, FieldRef> = {};
      for (const fieldName of Object.keys(row.fields).sort()) {
        const apiName = requireName(fieldName, `${sobject} field`);
        if (apiName === "Id" || apiName === "attributes") {
          invalid(`${sobject}.${apiName} is set by Salesforce. Leave it out of the recipe.`);
        }
        const produced = evaluate(row.fields[fieldName] as FieldValue, row.index, `${sobject}.${apiName}`);
        if (isFieldRef(produced)) {
          pendingRefs[apiName] = produced;
          continue;
        }
        fields[apiName] = produced;
        if (typeof produced === "string" && produced.length >= 4) {
          sensitive.push(produced);
        }
      }
      drafts.push({
        referenceId: `r${drafts.length}`,
        sobject,
        name,
        index: row.index,
        order: drafts.length,
        fields,
        refs: {},
        pendingRefs,
      });
    }
  }
  if (drafts.length > MAX_RECIPE_RECORDS) {
    invalid(`DataSeed recipe has ${drafts.length} records. The maximum is ${MAX_RECIPE_RECORDS}.`);
  }

  const bySObject = new Map<string, Draft[]>();
  for (const draft of drafts) {
    const group = bySObject.get(draft.sobject);
    if (group === undefined) {
      bySObject.set(draft.sobject, [draft]);
    } else {
      group.push(draft);
    }
  }

  for (const draft of drafts) {
    for (const [field, spec] of Object.entries(draft.pendingRefs)) {
      const candidates = bySObject.get(spec.sobject);
      if (candidates === undefined || candidates.length === 0) {
        invalid(`${draft.sobject}.${field} references ${spec.sobject}, which is not in the recipe.`);
      }
      let target: Draft | undefined;
      if (spec.name !== undefined) {
        target = candidates.find((candidate) => candidate.name === spec.name);
        if (target === undefined) {
          invalid(`${draft.sobject}.${field} references ${spec.sobject} '${spec.name}', which is not a record name.`);
        }
      } else if (spec.index !== undefined) {
        if (!Number.isInteger(spec.index) || spec.index < 0) {
          invalid(`${draft.sobject}.${field} reference index must be a whole number of at least 0.`);
        }
        target = candidates[spec.index];
        if (target === undefined) {
          invalid(
            `${draft.sobject}.${field} references ${spec.sobject} index ${spec.index}, ` +
              `but that sObject has ${candidates.length} records.`,
          );
        }
      } else {
        const aligned = draft.index < candidates.length ? draft.index : draft.index % candidates.length;
        target = candidates[aligned];
      }
      if (target === undefined) {
        invalid(`${draft.sobject}.${field} does not resolve to a ${spec.sobject} record.`);
      }
      if (target.referenceId === draft.referenceId) {
        invalid(`${draft.sobject}.${field} references itself.`);
      }
      draft.refs[field] = target.referenceId;
    }
  }

  const records = topological(drafts);
  const tally = new Map<string, number>();
  const countOrder: string[] = [];
  for (const draft of drafts) {
    if (!tally.has(draft.sobject)) {
      countOrder.push(draft.sobject);
    }
    tally.set(draft.sobject, (tally.get(draft.sobject) ?? 0) + 1);
  }
  const counts = countOrder.map((sobject) => ({ sobject, count: tally.get(sobject) ?? 0 }));
  const hash = sha256Hex(
    canonicalJson(
      drafts.map((draft) => ({
        fields: {
          ...draft.fields,
          ...Object.fromEntries(Object.entries(draft.refs).map(([field, reference]) => [field, { ref: reference }])),
        },
        referenceId: draft.referenceId,
        sobject: draft.sobject,
        ...(draft.name === undefined ? {} : { name: draft.name }),
      })),
    ),
  );
  return {
    hash,
    counts,
    records,
    requests: planInserts(records),
    sensitive,
  };
};

const topological = (drafts: ReadonlyArray<Draft>): CompiledRecord[] => {
  const byId = new Map(drafts.map((draft) => [draft.referenceId, draft]));
  const indegree = new Map<string, number>();
  const children = new Map<string, string[]>();
  for (const draft of drafts) {
    indegree.set(draft.referenceId, 0);
    children.set(draft.referenceId, []);
  }
  for (const draft of drafts) {
    const parents = [...new Set(Object.values(draft.refs))];
    indegree.set(draft.referenceId, parents.length);
    for (const parent of parents) {
      if (!byId.has(parent)) {
        invalid(`Reference ${parent} is not a record in this recipe.`);
      }
      children.get(parent)?.push(draft.referenceId);
    }
  }
  const ready = drafts.filter((draft) => indegree.get(draft.referenceId) === 0).map((draft) => draft.referenceId);
  ready.sort((left, right) => (byId.get(left)?.order ?? 0) - (byId.get(right)?.order ?? 0));
  const ordered: CompiledRecord[] = [];
  let cursor = 0;
  while (cursor < ready.length) {
    const next = ready[cursor];
    cursor += 1;
    if (next === undefined) {
      break;
    }
    const draft = byId.get(next);
    if (draft === undefined) {
      break;
    }
    ordered.push({
      referenceId: draft.referenceId,
      sobject: draft.sobject,
      fields: draft.fields,
      refs: draft.refs,
    });
    const unlocked: string[] = [];
    for (const child of children.get(next) ?? []) {
      const degree = (indegree.get(child) ?? 1) - 1;
      indegree.set(child, degree);
      if (degree === 0) {
        unlocked.push(child);
      }
    }
    if (unlocked.length > 0) {
      unlocked.sort((left, right) => (byId.get(left)?.order ?? 0) - (byId.get(right)?.order ?? 0));
      ready.push(...unlocked);
      const tail = ready
        .slice(cursor)
        .sort((left, right) => (byId.get(left)?.order ?? 0) - (byId.get(right)?.order ?? 0));
      ready.splice(cursor, ready.length - cursor, ...tail);
    }
  }
  if (ordered.length !== drafts.length) {
    const stuck = drafts.filter((draft) => !ordered.some((record) => record.referenceId === draft.referenceId));
    const names = [...new Set(stuck.map((draft) => draft.sobject))].join(", ");
    invalid(`Recipe has a reference cycle involving ${names}.`);
  }
  return ordered;
};

const componentId = (parent: Map<string, string>, id: string): string => {
  const found = parent.get(id);
  if (found === undefined || found === id) {
    parent.set(id, id);
    return id;
  }
  const root = componentId(parent, found);
  parent.set(id, root);
  return root;
};

const depthOf = (
  records: ReadonlyMap<string, CompiledRecord>,
  id: string,
  memo: Map<string, number>,
  stack: Set<string>,
): number => {
  const cached = memo.get(id);
  if (cached !== undefined) {
    return cached;
  }
  if (stack.has(id)) {
    invalid("Recipe has a reference cycle.");
  }
  stack.add(id);
  const record = records.get(id);
  const parents = record === undefined ? [] : [...new Set(Object.values(record.refs))];
  const depth =
    parents.length === 0 ? 1 : 1 + Math.max(...parents.map((parent) => depthOf(records, parent, memo, stack)));
  stack.delete(id);
  memo.set(id, depth);
  return depth;
};

/**
 * Graph requests when every connected component fits the Composite Graph
 * limits. A component that is too wide, too deep, or uses too many sObject
 * types is inserted later with sObject Collections, parents first, so
 * references become real ids.
 */
export const planInserts = (records: ReadonlyArray<CompiledRecord>): InsertRequest[] => {
  const byId = new Map(records.map((record) => [record.referenceId, record]));
  const parent = new Map<string, string>();
  for (const record of records) {
    parent.set(record.referenceId, record.referenceId);
  }
  for (const record of records) {
    for (const target of Object.values(record.refs)) {
      const left = componentId(parent, record.referenceId);
      const right = componentId(parent, target);
      if (left !== right) {
        parent.set(left, right);
      }
    }
  }
  const groups = new Map<string, CompiledRecord[]>();
  for (const record of records) {
    const root = componentId(parent, record.referenceId);
    const group = groups.get(root);
    if (group === undefined) {
      groups.set(root, [record]);
    } else {
      group.push(record);
    }
  }
  const memo = new Map<string, number>();
  const eligible: CompiledRecord[][] = [];
  const collections: CompiledRecord[] = [];
  for (const group of groups.values()) {
    const types = new Set(group.map((record) => record.sobject));
    const depth = Math.max(...group.map((record) => depthOf(byId, record.referenceId, memo, new Set())));
    if (group.length <= GRAPH_MAX_NODES && depth <= GRAPH_MAX_DEPTH && types.size <= GRAPH_MAX_DISTINCT_TYPES) {
      eligible.push(group);
    } else {
      collections.push(...group);
    }
  }

  const requests: InsertRequest[] = [];
  let graphNumber = 0;
  let current: CompiledRecord[] = [];
  let currentTypes = new Set<string>();
  const flushGraph = (): void => {
    if (current.length === 0) {
      return;
    }
    const graphs = [{ graphId: `g${graphNumber}`, records: current }];
    if (graphs.length > GRAPH_MAX_GRAPHS) {
      invalid(`Composite graph request has ${graphs.length} graphs. The limit is ${GRAPH_MAX_GRAPHS}.`);
    }
    requests.push({ kind: "graph", graphs });
    graphNumber += 1;
    current = [];
    currentTypes = new Set();
  };
  for (const group of eligible) {
    const types = new Set(group.map((record) => record.sobject));
    const merged = new Set([...currentTypes, ...types]);
    if (
      current.length > 0 &&
      (current.length + group.length > GRAPH_MAX_NODES || merged.size > GRAPH_MAX_DISTINCT_TYPES)
    ) {
      flushGraph();
    }
    current.push(...group);
    currentTypes = new Set([...currentTypes, ...types]);
  }
  flushGraph();

  let chunk: CompiledRecord[] = [];
  const referencedInChunk = new Set<string>();
  const flushChunk = (): void => {
    if (chunk.length === 0) {
      return;
    }
    requests.push({ kind: "collection", records: chunk });
    chunk = [];
    referencedInChunk.clear();
  };
  for (const record of collections) {
    const dependsOnChunk = Object.values(record.refs).some((target) => referencedInChunk.has(target));
    const typeChanged = chunk.length > 0 && chunk[0]?.sobject !== record.sobject;
    if (chunk.length >= COLLECTION_MAX_RECORDS || typeChanged || dependsOnChunk) {
      flushChunk();
    }
    chunk.push(record);
    referencedInChunk.add(record.referenceId);
  }
  flushChunk();
  return requests;
};
