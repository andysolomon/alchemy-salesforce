/** One sObject row. `Id` is always set by {@link RecordStore.seed}. */
export type SfRecord = Record<string, unknown>;

/**
 * Records keyed by sObject API name, then Id.
 *
 * Adding a resource does not add another map. Handlers call `seed`, `edit`,
 * `list`, `remove`, and `get`. The id counter is not reset, matching the
 * previous mock, so ids stay unique across `reset()`.
 */
export class RecordStore {
  private readonly tables = new Map<string, Map<string, SfRecord>>();
  private sequence = 0;

  nextId(prefix: string): string {
    this.sequence += 1;
    return `${prefix}${String(this.sequence).padStart(12, "0")}`;
  }

  private table(sobject: string): Map<string, SfRecord> {
    let rows = this.tables.get(sobject);
    if (rows === undefined) {
      rows = new Map();
      this.tables.set(sobject, rows);
    }
    return rows;
  }

  seed(sobject: string, id: string, fields: SfRecord): string {
    this.table(sobject).set(id, { ...fields, Id: id });
    return id;
  }

  edit(sobject: string, id: string, fields: SfRecord): void {
    const current = this.get(sobject, id);
    if (current === undefined) {
      throw new Error(`No ${sobject} ${id}`);
    }
    this.table(sobject).set(id, { ...current, ...fields, Id: id });
  }

  list(sobject: string): SfRecord[] {
    return [...this.table(sobject).values()];
  }

  /** Delete one row, or every row of `sobject` when `id` is omitted. */
  remove(sobject: string, id?: string): boolean {
    if (id === undefined) {
      const had = this.table(sobject).size > 0;
      this.table(sobject).clear();
      return had;
    }
    return this.table(sobject).delete(id);
  }

  get(sobject: string, id: string): SfRecord | undefined {
    return this.table(sobject).get(id);
  }

  /** The sObject whose table holds `id`. Ids are unique across tables. */
  typeOf(id: string): string | undefined {
    for (const [sobject, rows] of this.tables) {
      if (rows.has(id)) {
        return sobject;
      }
    }
    return undefined;
  }

  /** Copy of every row, for {@link restore} to undo a failed transaction. */
  snapshot(): StoreSnapshot {
    return new Map(
      [...this.tables].map(([sobject, rows]) => [
        sobject,
        new Map([...rows].map(([id, row]) => [id, { ...row }])),
      ]),
    );
  }

  restore(snapshot: StoreSnapshot): void {
    this.tables.clear();
    for (const [sobject, rows] of snapshot) {
      this.tables.set(sobject, new Map(rows));
    }
  }

  reset(): void {
    this.tables.clear();
  }
}

export type StoreSnapshot = ReadonlyMap<string, ReadonlyMap<string, SfRecord>>;

/** Table for rows a test adds with {@link SeedRecords.set}. No sObject has this name. */
const UNTYPED = "";

/**
 * The rows Composite Graph and sObject Collections created, by Id.
 *
 * A view, not a second copy: the rows live in the {@link RecordStore}, so SOQL
 * and the REST row routes see them too. A row deleted anywhere leaves this view.
 */
export class SeedRecords {
  private readonly ids = new Set<string>();

  constructor(private readonly store: RecordStore) {}

  /** Store a created row under its sObject and list it here. */
  add(sobject: string, id: string, fields: SfRecord): void {
    this.store.seed(sobject, id, fields);
    this.ids.add(id);
  }

  /** Add a row that has no sObject, such as one the provider must leave alone. */
  set(id: string, fields: SfRecord): this {
    this.add(UNTYPED, id, fields);
    return this;
  }

  get(id: string): SfRecord | undefined {
    const sobject = this.ids.has(id) ? this.store.typeOf(id) : undefined;
    return sobject === undefined ? undefined : this.store.get(sobject, id);
  }

  has(id: string): boolean {
    return this.get(id) !== undefined;
  }

  delete(id: string): boolean {
    const sobject = this.ids.delete(id) ? this.store.typeOf(id) : undefined;
    return sobject !== undefined && this.store.remove(sobject, id);
  }

  keys(): string[] {
    return [...this.ids].filter((id) => this.store.typeOf(id) !== undefined);
  }

  get size(): number {
    return this.keys().length;
  }

  clear(): void {
    for (const id of [...this.ids]) {
      this.delete(id);
    }
  }
}
