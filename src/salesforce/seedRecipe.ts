import { Faker, en } from "@faker-js/faker";
import { errorMessage } from "./errors.js";
import { sha256Hex } from "./hash.js";

/** A problem in the recipe. The message names groups, records and fields, never a field value. */
export class SeedRecipeError extends Error {}

export interface SeedRef {
  readonly group: string;
  /** Zero-based position in the group. */
  readonly index?: number;
  /** The `name` of a record in a group that lists `records`. */
  readonly name?: string;
}
/** A number selects a record by position and a string selects it by `name`. */
export const seedRef = (group: string, record: number | string = 0): SeedRef =>
  typeof record === "string" ? { group, name: record } : { group, index: record };

type Scalar = string | number | boolean | null;
/** A `Date` is written as its UTC calendar date, `YYYY-MM-DD`. */
type Fields = Readonly<Record<string, Scalar | Date | SeedRef>>;
type FieldSource = Fields | ((context: SeedContext) => Fields);
export interface SeedContext {
  readonly index: number;
  readonly faker: Faker;
}
export interface SeedRecord {
  /** What `seedRef(group, name)` refers to. Not sent to Salesforce. */
  readonly name?: string;
  readonly fields: FieldSource;
}
export type SeedGroup =
  | {
      readonly object: string;
      readonly count?: number;
      readonly fields: FieldSource;
      readonly records?: never;
    }
  | {
      readonly object: string;
      readonly records: ReadonlyArray<SeedRecord>;
      readonly count?: never;
      readonly fields?: never;
    };
export type SeedRecipe = Readonly<Record<string, SeedGroup>>;

interface ResolvedRef {
  readonly group: string;
  readonly index: number;
}
export interface SeedRow {
  readonly key: string;
  readonly object: string;
  readonly fields: Readonly<Record<string, Scalar | ResolvedRef>>;
}

const apiName = /^[A-Za-z][A-Za-z0-9_]*$/;
export const refKey = (ref: ResolvedRef) => JSON.stringify([ref.group, ref.index]);

function reject(message: string): never {
  throw new SeedRecipeError(message);
}
const kind = (value: unknown) =>
  value === undefined
    ? "undefined"
    : Array.isArray(value)
      ? "an array"
      : typeof value === "object"
        ? "an object"
        : typeof value === "function"
          ? "a function"
          : `a ${typeof value}`;

/** Evaluate generators once and hash their concrete output in canonical field order. */
export const compileRecipe = (recipe: SeedRecipe, seed: number) => {
  if (!Number.isSafeInteger(seed)) reject("seed must be a whole number.");
  const faker = new Faker({ locale: [en] });
  faker.seed(seed);
  faker.setDefaultRefDate("2024-01-01T00:00:00.000Z");
  const drafts: {
    key: string;
    label: string;
    object: string;
    fields: [string, Scalar | SeedRef][];
  }[] = [];
  const sizes = new Map<string, number>();
  const names = new Map<string, Map<string, number>>();
  for (const group of Object.keys(recipe).sort()) {
    const { object, count, fields, records } = recipe[group];
    if (typeof object !== "string" || !apiName.test(object))
      reject(`Group "${group}": object must be an sObject API name such as Account or Invoice__c.`);
    if (records !== undefined && (count !== undefined || fields !== undefined))
      reject(`Group "${group}" sets records together with count or fields. Use one form.`);
    if (records !== undefined && !Array.isArray(records))
      reject(`Group "${group}": records must be an array.`);
    const total = records?.length ?? count ?? 1;
    if (!Number.isSafeInteger(total) || total < 0)
      reject(`Group "${group}": count must be a whole number of at least 0.`);
    sizes.set(group, total);
    const named = new Map<string, number>();
    names.set(group, named);
    for (let index = 0; index < total; index++) {
      const label = `Group "${group}" record ${index}`;
      const record = records?.[index];
      if (records && (record === null || typeof record !== "object"))
        reject(`${label} must be an object with fields.`);
      if (record?.name !== undefined) {
        if (typeof record.name !== "string" || !record.name)
          reject(`${label}: name must be a non-empty string.`);
        if (named.has(record.name))
          reject(`Group "${group}" uses the record name "${record.name}" more than once.`);
        named.set(record.name, index);
      }
      const source = records ? record!.fields : fields;
      let values: unknown = source;
      if (typeof source === "function") {
        try {
          values = source({ index, faker });
        } catch (cause) {
          reject(`${label}: the fields generator threw. ${errorMessage(cause)}`);
        }
      }
      if (values === null || typeof values !== "object" || Array.isArray(values))
        reject(`${label}: fields must be an object of field names and values.`);
      const row: [string, Scalar | SeedRef][] = [];
      for (const [name, value] of Object.entries(values as Record<string, unknown>).sort(([a], [b]) =>
        a < b ? -1 : a > b ? 1 : 0,
      )) {
        if (!apiName.test(name)) reject(`${label}: "${name}" is not a field API name.`);
        if (/^(id|attributes)$/i.test(name)) reject(`${label}: ${name} is set by Salesforce. Leave it out.`);
        if (value === null || typeof value === "boolean" || typeof value === "string") {
          row.push([name, value]);
        } else if (typeof value === "number") {
          if (!Number.isFinite(value)) reject(`${label} field ${name} is not a finite number.`);
          row.push([name, value]);
        } else if (value instanceof Date) {
          if (Number.isNaN(value.getTime())) reject(`${label} field ${name} is an invalid Date.`);
          row.push([name, value.toISOString().slice(0, 10)]);
        } else if (
          typeof value === "object" &&
          typeof (value as SeedRef).group === "string" &&
          (typeof (value as SeedRef).name === "string" || Number.isSafeInteger((value as SeedRef).index))
        ) {
          row.push([name, value as SeedRef]);
        } else {
          reject(
            `${label} field ${name} is ${kind(value)}. Use a string, number, boolean, null, Date or seedRef().`,
          );
        }
      }
      drafts.push({ key: refKey({ group, index }), label, object, fields: row });
    }
  }

  const rows = new Map<string, SeedRow>();
  for (const draft of drafts) {
    const fields = draft.fields.map(([name, value]): [string, Scalar | ResolvedRef] => {
      if (value === null || typeof value !== "object") return [name, value];
      const from = `${draft.label} field ${name}`;
      const size = sizes.get(value.group);
      if (size === undefined) reject(`${from} references group "${value.group}", which is not in the recipe.`);
      const index = value.name === undefined ? value.index! : names.get(value.group)!.get(value.name);
      if (index === undefined)
        reject(`${from} references "${value.name}", but group "${value.group}" has no record named "${value.name}".`);
      if (index < 0 || index >= size)
        reject(`${from} references record ${index} of group "${value.group}", which has ${size} record(s).`);
      return [name, { group: value.group, index }];
    });
    rows.set(draft.key, { key: draft.key, object: draft.object, fields: Object.fromEntries(fields) });
  }

  const pending = new Map<string, number>();
  const children = new Map<string, string[]>();
  let ready: SeedRow[] = [];
  for (const row of rows.values()) {
    const parents = new Set(
      Object.values(row.fields)
        .filter((v): v is ResolvedRef => v !== null && typeof v === "object")
        .map(refKey),
    );
    if (!parents.size) ready.push(row);
    pending.set(row.key, parents.size);
    for (const key of parents) {
      const list = children.get(key) ?? [];
      list.push(row.key);
      children.set(key, list);
    }
  }
  const levels: SeedRow[][] = [];
  let visited = 0;
  while (ready.length) {
    levels.push(ready);
    visited += ready.length;
    const next: SeedRow[] = [];
    for (const row of ready) {
      for (const child of children.get(row.key) ?? []) {
        const remaining = pending.get(child)! - 1;
        pending.set(child, remaining);
        if (!remaining) next.push(rows.get(child)!);
      }
    }
    ready = next;
  }
  if (visited !== rows.size) {
    const stuck = [...pending].filter(([, left]) => left > 0).map(([key]) => `"${JSON.parse(key)[0]}"`);
    reject(`The recipe has a reference cycle involving ${[...new Set(stuck)].join(", ")}.`);
  }
  return { levels, hash: sha256Hex(JSON.stringify(levels)) };
};
