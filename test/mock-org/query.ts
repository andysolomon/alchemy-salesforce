import type { OrgContext } from "./context.js";
import { apiError, type ApiResult } from "./http.js";
import type { SfRecord } from "./store.js";
import { executeSoql, MockSoqlError, UnknownSObjectError } from "./soql.js";

const rowsFor = (ctx: OrgContext, name: string): SfRecord[] | undefined => {
  const handler = ctx.handlers.get(name);
  if (handler === undefined) {
    return undefined;
  }
  if (handler.rows !== undefined) {
    return handler.rows(ctx);
  }
  return ctx.store.list(name).map((row) => (handler.present !== undefined ? handler.present(row, ctx) : { ...row }));
};

/** Same paging shape as the previous mock, including `setPageSize`. */
export const writePage = (ctx: OrgContext, rows: readonly SfRecord[]): Record<string, unknown> => {
  const page = rows.slice(0, ctx.pageSize);
  const rest = rows.slice(ctx.pageSize);
  let nextRecordsUrl: string | undefined;
  if (rest.length > 0) {
    const locator = ctx.store.nextId("01g");
    ctx.pages.set(locator, rest);
    nextRecordsUrl = `/services/data/v68.0/query/${locator}`;
  }
  return {
    totalSize: rows.length,
    done: rest.length === 0,
    ...(nextRecordsUrl === undefined ? {} : { nextRecordsUrl }),
    records: page,
  };
};

/** The Query and QueryAll resources. Nothing here is soft-deleted, so both return the same rows. */
export const isQueryPath = (pathname: string): boolean => /\/query(?:All)?\/?$/i.test(pathname);

export const runQuery = (ctx: OrgContext, soql: string): ApiResult => {
  try {
    const result = executeSoql(soql, (name) => rowsFor(ctx, name));
    if ("count" in result) {
      return { status: 200, body: { totalSize: result.count, done: true, records: [] } };
    }
    return { status: 200, body: writePage(ctx, result.records) };
  } catch (error) {
    if (error instanceof UnknownSObjectError) {
      return apiError(400, "INVALID_TYPE", error.message);
    }
    if (error instanceof MockSoqlError) {
      return apiError(400, "MALFORMED_QUERY", error.message);
    }
    throw error;
  }
};
