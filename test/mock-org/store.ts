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

  reset(): void {
    this.tables.clear();
  }
}
