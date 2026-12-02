/**
 * Subset of SOQL used by the providers, plus the operators the mock tests cover.
 * Anything else throws {@link MockSoqlError} instead of returning the wrong rows.
 *
 * Supported: `=`, `!=`, `IN (...)`, `AND`, `LIKE`, `ORDER BY`, `LIMIT`,
 * dotted relationship fields (`Assignee.Username`), and `COUNT()`.
 * String `=` / `!=` / `IN` are case-sensitive, which matches the previous mock.
 * `LIKE` is case-insensitive, as in Salesforce, with `%` and `_` wildcards.
 */

export class MockSoqlError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MockSoqlError";
  }
}

/** Query names an sObject this mock does not implement. */
export class UnknownSObjectError extends Error {
  constructor(readonly sobject: string) {
    super(`sObject type '${sobject}' is not supported.`);
    this.name = "UnknownSObjectError";
  }
}

export type SoqlLiteral = string | number | boolean | null;

export type SoqlPredicate =
  | { readonly op: "=" | "!="; readonly field: string; readonly value: SoqlLiteral }
  | { readonly op: "LIKE"; readonly field: string; readonly pattern: string }
  | { readonly op: "IN"; readonly field: string; readonly values: readonly SoqlLiteral[] };

export interface SoqlQuery {
  readonly count: boolean;
  readonly sobject: string;
  readonly where: readonly SoqlPredicate[];
  readonly orderBy: readonly { readonly field: string; readonly direction: "ASC" | "DESC" }[];
  readonly limit: number | undefined;
}

const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)*/;

class Parser {
  private index = 0;

  constructor(private readonly input: string) {}

  fail(detail: string): never {
    throw new MockSoqlError(`Mock SOQL ${detail}: ${this.input}`);
  }

  private rest(): string {
    return this.input.slice(this.index);
  }

  private skip(): void {
    const match = /^\s+/.exec(this.rest());
    if (match !== null) {
      this.index += match[0].length;
    }
  }

  private starts(word: string): boolean {
    this.skip();
    const rest = this.rest();
    if (rest.slice(0, word.length).toLowerCase() !== word.toLowerCase()) {
      return false;
    }
    const next = rest[word.length];
    return next === undefined || !/[A-Za-z0-9_]/.test(next);
  }

  private consume(word: string): void {
    if (!this.starts(word)) {
      this.fail(`could not parse near '${this.rest().slice(0, 40)}' (expected ${word})`);
    }
    this.skip();
    this.index += word.length;
  }

  private identifier(): string {
    this.skip();
    const match = IDENTIFIER.exec(this.rest());
    if (match === null) {
      this.fail(`could not parse a field near '${this.rest().slice(0, 40)}'`);
    }
    this.index += match[0].length;
    return match[0];
  }

  private literal(): SoqlLiteral {
    this.skip();
    const rest = this.rest();
    if (rest.startsWith("'")) {
      let value = "";
      let cursor = 1;
      while (cursor < rest.length) {
        const char = rest[cursor];
        if (char === "\\") {
          const escaped = rest[cursor + 1];
          if (escaped === undefined) {
            this.fail("has an unfinished escape in a string");
          }
          if (escaped === "n") {
            value += "\n";
          } else if (escaped === "r") {
            value += "\r";
          } else if (escaped === "'" || escaped === "\\") {
            value += escaped;
          } else {
            this.fail(`does not support escape \\${escaped}`);
          }
          cursor += 2;
          continue;
        }
        if (char === "'") {
          this.index += cursor + 1;
          return value;
        }
        value += char;
        cursor += 1;
      }
      this.fail("has an unterminated string");
    }
    const word = /^[A-Za-z]+/.exec(rest);
    if (word !== null) {
      const text = word[0].toLowerCase();
      if (text === "null") {
        this.index += word[0].length;
        return null;
      }
      if (text === "true") {
        this.index += word[0].length;
        return true;
      }
      if (text === "false") {
        this.index += word[0].length;
        return false;
      }
      this.fail(`does not support literal '${word[0]}'`);
    }
    const number = /^-?\d+(?:\.\d+)?/.exec(rest);
    if (number !== null) {
      this.index += number[0].length;
      return Number(number[0]);
    }
    this.fail(`could not parse a value near '${rest.slice(0, 40)}'`);
  }

  private list(): SoqlLiteral[] {
    this.skip();
    if (!this.rest().startsWith("(")) {
      this.fail("expected '(' after IN");
    }
    this.index += 1;
    const values: SoqlLiteral[] = [];
    this.skip();
    if (this.rest().startsWith(")")) {
      this.fail("does not support an empty IN list");
    }
    for (;;) {
      values.push(this.literal());
      this.skip();
      const rest = this.rest();
      if (rest.startsWith(",")) {
        this.index += 1;
        continue;
      }
      if (rest.startsWith(")")) {
        this.index += 1;
        return values;
      }
      this.fail(`could not parse an IN list near '${rest.slice(0, 40)}'`);
    }
  }

  private predicate(): SoqlPredicate {
    const field = this.identifier();
    if (this.starts("NOT")) {
      this.fail("does not support NOT");
    }
    if (this.starts("LIKE")) {
      this.consume("LIKE");
      const pattern = this.literal();
      if (typeof pattern !== "string") {
        this.fail("requires a string pattern after LIKE");
      }
      return { op: "LIKE", field, pattern };
    }
    if (this.starts("IN")) {
      this.consume("IN");
      return { op: "IN", field, values: this.list() };
    }
    this.skip();
    const rest = this.rest();
    let op: "=" | "!=";
    if (rest.startsWith("!=")) {
      op = "!=";
      this.index += 2;
    } else if (rest.startsWith("=")) {
      op = "=";
      this.index += 1;
    } else {
      this.fail(`does not support condition '${field} ${rest.slice(0, 40)}'`);
    }
    return { op, field, value: this.literal() };
  }

  parse(): SoqlQuery {
    this.consume("SELECT");
    let count = false;
    if (this.starts("COUNT")) {
      this.consume("COUNT");
      this.skip();
      if (!this.rest().startsWith("(")) {
        this.fail("expected COUNT()");
      }
      this.index += 1;
      this.skip();
      if (this.rest().startsWith(")")) {
        this.index += 1;
        count = true;
      } else {
        this.fail("only supports COUNT(), not COUNT(field)");
      }
    } else {
      // The mock returns stored rows whole. The select list is checked so a
      // function or subquery fails here instead of being ignored.
      for (;;) {
        this.skip();
        if (this.rest().startsWith("(")) {
          this.fail("does not support subqueries");
        }
        this.identifier();
        this.skip();
        if (this.rest().startsWith("(")) {
          this.fail("does not support functions in the select list");
        }
        if (this.rest().startsWith(",")) {
          this.index += 1;
          continue;
        }
        break;
      }
    }
    this.consume("FROM");
    const sobject = this.identifier();
    if (sobject.includes(".")) {
      this.fail("does not support relationship queries in FROM");
    }
    const where: SoqlPredicate[] = [];
    if (this.starts("WHERE")) {
      this.consume("WHERE");
      for (;;) {
        where.push(this.predicate());
        if (this.starts("AND")) {
          this.consume("AND");
          continue;
        }
        if (this.starts("OR")) {
          this.fail("does not support OR");
        }
        break;
      }
    }
    const orderBy: { field: string; direction: "ASC" | "DESC" }[] = [];
    if (this.starts("ORDER")) {
      this.consume("ORDER");
      this.consume("BY");
      for (;;) {
        const field = this.identifier();
        let direction: "ASC" | "DESC" = "ASC";
        if (this.starts("ASC")) {
          this.consume("ASC");
        } else if (this.starts("DESC")) {
          this.consume("DESC");
          direction = "DESC";
        }
        if (this.starts("NULLS")) {
          this.fail("does not support NULLS FIRST or NULLS LAST");
        }
        orderBy.push({ field, direction });
        this.skip();
        if (this.rest().startsWith(",")) {
          this.index += 1;
          continue;
        }
        break;
      }
    }
    let limit: number | undefined;
    if (this.starts("LIMIT")) {
      this.consume("LIMIT");
      this.skip();
      const match = /^\d+/.exec(this.rest());
      if (match === null) {
        this.fail("requires an integer after LIMIT");
      }
      this.index += match[0].length;
      limit = Number(match[0]);
    }
    if (this.starts("OFFSET") || this.starts("GROUP") || this.starts("HAVING") || this.starts("WITH") || this.starts("FOR")) {
      this.fail(`does not support '${this.rest().trim().split(/\s+/)[0] ?? ""}'`);
    }
    this.skip();
    if (this.index !== this.input.length) {
      this.fail(`does not support '${this.rest().trim()}'`);
    }
    return { count, sobject, where, orderBy, limit };
  }
}

export const parseSoql = (soql: string): SoqlQuery => new Parser(soql.trim()).parse();

const fieldOf = (record: Record<string, unknown>, field: string): unknown => {
  const [head, ...rest] = field.split(".");
  if (head === undefined) {
    return undefined;
  }
  const value = record[head];
  if (rest.length === 0) {
    return value;
  }
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  return fieldOf(value as Record<string, unknown>, rest.join("."));
};

const likePattern = (pattern: string): RegExp => {
  let source = "";
  for (let index = 0; index < pattern.length; index += 1) {
    const char = pattern[index];
    if (char === "\\" && index + 1 < pattern.length) {
      const next = pattern[index + 1] ?? "";
      if (next === "%" || next === "_" || next === "\\") {
        source += next.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        index += 1;
        continue;
      }
    }
    if (char === "%") {
      source += ".*";
    } else if (char === "_") {
      source += ".";
    } else {
      source += (char ?? "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    }
  }
  return new RegExp(`^${source}$`, "i");
};

const matches = (record: Record<string, unknown>, predicate: SoqlPredicate): boolean => {
  const value = fieldOf(record, predicate.field);
  if (predicate.op === "LIKE") {
    return typeof value === "string" && likePattern(predicate.pattern).test(value);
  }
  if (predicate.op === "IN") {
    return predicate.values.some((candidate) => candidate === value);
  }
  const equal = value === predicate.value;
  return predicate.op === "=" ? equal : !equal;
};

const compareValues = (left: unknown, right: unknown): number => {
  if (Object.is(left, right)) {
    return 0;
  }
  if (left === null || left === undefined) {
    return -1;
  }
  if (right === null || right === undefined) {
    return 1;
  }
  if (typeof left === "number" && typeof right === "number") {
    return left - right;
  }
  return String(left).localeCompare(String(right));
};

export const applySoql = (
  query: SoqlQuery,
  rows: readonly Record<string, unknown>[],
): { readonly count: number } | { readonly records: Record<string, unknown>[] } => {
  let matched = rows.filter((row) => query.where.every((predicate) => matches(row, predicate)));
  if (query.orderBy.length > 0) {
    const order = query.orderBy;
    matched = [...matched].sort((left, right) => {
      for (const term of order) {
        const compared = compareValues(fieldOf(left, term.field), fieldOf(right, term.field));
        if (compared !== 0) {
          return term.direction === "DESC" ? -compared : compared;
        }
      }
      return 0;
    });
  }
  if (query.limit !== undefined) {
    matched = matched.slice(0, query.limit);
  }
  if (query.count) {
    return { count: matched.length };
  }
  return { records: matched };
};

export const executeSoql = (
  soql: string,
  resolve: (sobject: string) => Record<string, unknown>[] | undefined,
): { readonly count: number } | { readonly records: Record<string, unknown>[] } => {
  const query = parseSoql(soql);
  const rows = resolve(query.sobject);
  if (rows === undefined) {
    throw new UnknownSObjectError(query.sobject);
  }
  return applySoql(query, rows);
};
