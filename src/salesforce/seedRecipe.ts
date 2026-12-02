import { Faker, en } from "@faker-js/faker";
import { sha256Hex } from "./hash.js";

export interface SeedRef {
  readonly group: string;
  readonly index: number;
}
export const seedRef = (group: string, index = 0): SeedRef => ({
  group,
  index,
});

type Scalar = string | number | boolean | null;
type Fields = Readonly<Record<string, Scalar | SeedRef>>;
export interface SeedContext {
  readonly index: number;
  readonly faker: Faker;
}
export interface SeedGroup {
  readonly object: string;
  readonly count?: number;
  readonly fields: Fields | ((context: SeedContext) => Fields);
}
export type SeedRecipe = Readonly<Record<string, SeedGroup>>;
export interface SeedRow {
  readonly key: string;
  readonly object: string;
  readonly fields: Fields;
}

const apiName = /^[A-Za-z][A-Za-z0-9_]*$/;
export const refKey = (ref: SeedRef) => JSON.stringify([ref.group, ref.index]);

/** Evaluate generators once and hash their concrete output in canonical field order. */
export const compileRecipe = (recipe: SeedRecipe, seed: number) => {
  if (!Number.isSafeInteger(seed)) throw new Error("Expected an integer seed.");
  const faker = new Faker({ locale: [en] });
  faker.seed(seed);
  faker.setDefaultRefDate("2024-01-01T00:00:00.000Z");
  const rows = new Map<string, SeedRow>();
  for (const group of Object.keys(recipe).sort()) {
    const { object, count = 1, fields } = recipe[group];
    if (!apiName.test(object) || !Number.isSafeInteger(count) || count < 0) {
      throw new Error("Invalid sObject name or record count.");
    }
    for (let index = 0; index < count; index++) {
      const values = typeof fields === "function" ? fields({ index, faker }) : fields;
      const entries = Object.entries(values).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
      for (const [name, value] of entries) {
        if (!apiName.test(name) || /^(id|attributes)$/i.test(name))
          throw new Error("Invalid seed field name.");
        if (
          value === null ||
          typeof value === "boolean" ||
          typeof value === "string" ||
          Number.isFinite(value)
        )
          continue;
        if (
          typeof value !== "object" ||
          typeof value.group !== "string" ||
          !Number.isSafeInteger(value.index)
        ) {
          throw new Error("Invalid seed field value.");
        }
      }
      const key = refKey(seedRef(group, index));
      rows.set(key, { key, object, fields: Object.fromEntries(entries) });
    }
  }

  const pending = new Map<string, number>();
  const children = new Map<string, string[]>();
  let ready: SeedRow[] = [];
  for (const row of rows.values()) {
    const parents = new Set(
      Object.values(row.fields)
        .filter((v): v is SeedRef => v !== null && typeof v === "object")
        .map(refKey),
    );
    if (!parents.size) ready.push(row);
    pending.set(row.key, parents.size);
    for (const key of parents) {
      if (!rows.has(key)) throw new Error("Seed reference points to a missing record.");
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
  if (visited !== rows.size) throw new Error("Seed recipe contains a reference cycle.");
  return { levels, hash: sha256Hex(JSON.stringify(levels)) };
};
