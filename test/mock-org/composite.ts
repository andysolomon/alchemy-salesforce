import type { OrgContext } from "./context.js";
import { firstUnknownField, unknownFieldMessage } from "./fields.js";
import { apiError, type ApiResult } from "./http.js";
import {
  COLLECTIONS_MAX_CHUNKS,
  COLLECTIONS_MAX_RECORDS,
  COMPOSITE_MAX_QUERY_SUBREQUESTS,
  COMPOSITE_MAX_SUBREQUESTS,
  GRAPH_MAX_DEPTH,
  GRAPH_MAX_DISTINCT_NODES,
  GRAPH_MAX_GRAPHS,
  GRAPH_MAX_NODES,
} from "./limits.js";
import { isQueryPath, runQuery } from "./query.js";
import { handleSObject } from "./rest-sobjects.js";
import type { SObjectHandler } from "./sobjects/handler.js";
import type { SfRecord } from "./store.js";

interface GraphNode {
  readonly referenceId?: string;
  readonly method?: string;
  readonly url?: string;
  readonly body?: SfRecord;
}

interface GraphRequest {
  readonly graphId?: string;
  readonly compositeRequest?: readonly GraphNode[];
}

/** `@{referenceId.id}`. A reference ID is any run of letters, digits, and underscores. */
const REFERENCE = /^@\{(\w+)\.id\}$/;

const referenceIn = (value: unknown): string | undefined =>
  typeof value === "string" ? REFERENCE.exec(value)?.[1] : undefined;

const parentIds = (body: unknown, known: ReadonlySet<string>): string[] => {
  const found: string[] = [];
  const walk = (value: unknown): void => {
    const ref = referenceIn(value);
    if (ref !== undefined) {
      if (known.has(ref)) {
        found.push(ref);
      }
      return;
    }
    if (Array.isArray(value)) {
      value.forEach(walk);
      return;
    }
    if (value !== null && typeof value === "object") {
      Object.values(value as SfRecord).forEach(walk);
    }
  };
  walk(body);
  return found;
};

const graphDepth = (nodes: readonly GraphNode[]): number => {
  const ids = new Set(nodes.flatMap((node) => (node.referenceId === undefined ? [] : [node.referenceId])));
  const parents = new Map(nodes.map((node) => [node.referenceId ?? "", parentIds(node.body, ids)]));
  const memo = new Map<string, number>();
  const depthOf = (id: string, stack: readonly string[]): number => {
    const cached = memo.get(id);
    if (cached !== undefined) {
      return cached;
    }
    if (stack.includes(id)) {
      return GRAPH_MAX_DEPTH + 1;
    }
    const above = parents.get(id) ?? [];
    const depth = above.length === 0 ? 1 : 1 + Math.max(...above.map((parent) => depthOf(parent, [...stack, id])));
    memo.set(id, depth);
    return depth;
  };
  if (nodes.length === 0) {
    return 0;
  }
  return Math.max(...nodes.map((node) => depthOf(node.referenceId ?? "", [])));
};

/** Different when the method, API version, or sObject type differs. */
const nodeIdentity = (node: GraphNode): string => {
  const method = (node.method ?? "POST").toUpperCase();
  const url = node.url ?? "";
  const match = /\/services\/data\/v([\d.]+)\/sobjects\/(\w+)/i.exec(url);
  if (match !== null) {
    return `${method}|v${match[1]}|${match[2]}`;
  }
  return `${method}|${url}`;
};

const sobjectInUrl = (url: string | undefined): string | undefined =>
  /\/sobjects\/(\w+)/i.exec(url ?? "")?.[1];

const limitError = (message: string): ApiResult => apiError(400, "COMPOSITE_LIMIT_EXCEEDED", message);

/** `body` with each reference replaced by its record Id, or the first reference no earlier node created. */
const resolveBody = (
  body: SfRecord,
  refs: ReadonlyMap<string, string>,
): { readonly fields: SfRecord } | { readonly missing: string } => {
  let missing: string | undefined;
  const resolve = (value: unknown): unknown => {
    const ref = referenceIn(value);
    if (ref !== undefined) {
      const id = refs.get(ref);
      if (id === undefined) {
        missing ??= ref;
      }
      return id;
    }
    if (Array.isArray(value)) {
      return value.map(resolve);
    }
    if (value !== null && typeof value === "object") {
      return Object.fromEntries(Object.entries(value as SfRecord).map(([key, entry]) => [key, resolve(entry)]));
    }
    return value;
  };
  const fields = resolve(body) as SfRecord;
  return missing === undefined ? { fields } : { missing };
};

const halted = {
  errorCode: "PROCESSING_HALTED",
  message: "The transaction was rolled back since another operation in the same transaction failed.",
};

interface GraphError {
  readonly errorCode: string;
  readonly message: string;
  readonly fields?: string[];
}

/** The sObject a node creates, or why Salesforce would refuse the node. */
const graphTarget = (
  node: GraphNode,
  ctx: OrgContext,
): { readonly handler: SObjectHandler } | { readonly error: GraphError } => {
  const type = sobjectInUrl(node.url);
  if (type === undefined) {
    return { error: { errorCode: "NOT_FOUND", message: "The requested resource does not exist" } };
  }
  const handler = ctx.handlers.get(type);
  if (handler === undefined) {
    return { error: { errorCode: "INVALID_TYPE", message: `sObject type '${type}' is not supported.` } };
  }
  if (node.body?.Name === "Reject this fixture") {
    return {
      error: {
        errorCode: "FIELD_CUSTOM_VALIDATION_EXCEPTION",
        message: `Fixture_Name rule refused ${String(node.body.Name)}`,
      },
    };
  }
  if (node.body !== undefined) {
    const unknown = firstUnknownField(handler.fields, node.body, handler.allowCustomFields === true);
    if (unknown !== undefined) {
      return { error: { errorCode: "INVALID_FIELD", message: unknownFieldMessage(type, unknown), fields: [unknown] } };
    }
  }
  return { handler };
};

/**
 * One graph is one transaction. Rows are staged and stored only after every
 * node is valid and every reference resolves, so a failed graph leaves nothing.
 */
const executeGraph = (ctx: OrgContext, graph: GraphRequest): Record<string, unknown> => {
  const nodes = graph.compositeRequest ?? [];
  const graphId = typeof graph.graphId === "string" ? graph.graphId : "seed";
  const failed = (cause: GraphNode, error: GraphError): Record<string, unknown> => ({
    graphId,
    isSuccessful: false,
    graphResponse: {
      compositeResponse: nodes.map((node) => ({
        referenceId: node.referenceId,
        httpStatusCode: 400,
        body: [node === cause ? error : halted],
      })),
    },
  });
  const creates: { readonly node: GraphNode; readonly handler: SObjectHandler }[] = [];
  for (const node of nodes) {
    const target = graphTarget(node, ctx);
    if ("error" in target) {
      return failed(node, target.error);
    }
    creates.push({ node, handler: target.handler });
  }
  const refs = new Map<string, string>();
  const staged: { readonly sobject: string; readonly id: string; readonly fields: SfRecord }[] = [];
  const replies: { referenceId: string | undefined; body: { id: string }; httpStatusCode: number }[] = [];
  for (const { node, handler } of creates) {
    const resolved = resolveBody(node.body ?? {}, refs);
    if ("missing" in resolved) {
      return failed(node, {
        errorCode: "PROCESSING_HALTED",
        message: `Invalid reference specified. No value for ${resolved.missing}.id found in ${resolved.missing}.`,
      });
    }
    const id = ctx.store.nextId(handler.idPrefix);
    staged.push({ sobject: handler.name, id, fields: resolved.fields });
    if (node.referenceId !== undefined) {
      refs.set(node.referenceId, id);
    }
    replies.push({ referenceId: node.referenceId, body: { id }, httpStatusCode: 201 });
  }
  for (const row of staged) {
    ctx.seedRecords.add(row.sobject, row.id, row.fields);
  }
  // Reversed on purpose: callers must match referenceId, not array order.
  replies.reverse();
  return { graphId, isSuccessful: true, graphResponse: { compositeResponse: replies } };
};

export const handleGraph = (ctx: OrgContext, payload: unknown): ApiResult => {
  const record = payload !== null && typeof payload === "object" ? (payload as { graphs?: unknown }) : undefined;
  const graphs = record !== undefined && Array.isArray(record.graphs) ? (record.graphs as GraphRequest[]) : undefined;
  if (graphs === undefined) {
    return apiError(400, "INVALID_INPUT", "graphs is required");
  }
  ctx.requests.push({ method: "POST", resource: "graph", body: payload });
  const fault = ctx.faults.take({ method: "POST", resource: "graph", body: payload });
  if (fault !== undefined) {
    return fault;
  }
  if (graphs.length > GRAPH_MAX_GRAPHS) {
    return limitError(`The maximum number of graphs in one payload is ${GRAPH_MAX_GRAPHS}.`);
  }
  const nodes = graphs.flatMap((graph) => graph.compositeRequest ?? []);
  if (nodes.length > GRAPH_MAX_NODES) {
    return limitError(`The maximum number of nodes in one payload is ${GRAPH_MAX_NODES}.`);
  }
  if (graphs.some((graph) => (graph.compositeRequest?.length ?? 0) > GRAPH_MAX_NODES)) {
    return limitError(`The maximum number of nodes in a graph is ${GRAPH_MAX_NODES}.`);
  }
  if (graphs.some((graph) => graphDepth(graph.compositeRequest ?? []) > GRAPH_MAX_DEPTH)) {
    return limitError(`The maximum depth of a graph is ${GRAPH_MAX_DEPTH}.`);
  }
  const distinct = new Set(nodes.map(nodeIdentity));
  if (distinct.size > GRAPH_MAX_DISTINCT_NODES) {
    return limitError(`The maximum number of different nodes in one payload is ${GRAPH_MAX_DISTINCT_NODES}.`);
  }
  return { status: 200, body: { graphs: graphs.map((graph) => executeGraph(ctx, graph)) } };
};

const recordType = (record: SfRecord): string | undefined => {
  const attributes = record.attributes;
  if (attributes !== null && typeof attributes === "object" && !Array.isArray(attributes)) {
    const type = (attributes as SfRecord).type;
    return typeof type === "string" ? type : undefined;
  }
  return undefined;
};

const chunkCount = (records: readonly SfRecord[]): number => {
  let chunks = 0;
  let previous: string | undefined;
  for (const record of records) {
    const type = recordType(record) ?? "";
    if (chunks === 0 || type !== previous) {
      chunks += 1;
      previous = type;
    }
  }
  return chunks;
};

interface ItemError {
  readonly statusCode: string;
  readonly message: string;
  readonly fields: readonly string[];
}

/** The sObject and columns of one Collections record, or why Salesforce would refuse it. */
const collectionTarget = (
  record: SfRecord,
  ctx: OrgContext,
): { readonly handler: SObjectHandler; readonly fields: SfRecord } | { readonly error: ItemError } => {
  if (record.Name === "Reject this fixture") {
    return {
      error: {
        statusCode: "FIELD_CUSTOM_VALIDATION_EXCEPTION",
        message: `Fixture_Name rule refused ${String(record.Name)}`,
        fields: ["Name"],
      },
    };
  }
  const type = recordType(record);
  if (type === undefined) {
    return { error: { statusCode: "INVALID_INPUT", message: "Each record needs an attributes type.", fields: [] } };
  }
  const handler = ctx.handlers.get(type);
  if (handler === undefined) {
    return { error: { statusCode: "INVALID_TYPE", message: `sObject type '${type}' is not supported.`, fields: [] } };
  }
  const unknown = firstUnknownField(handler.fields, record, handler.allowCustomFields === true);
  if (unknown !== undefined) {
    return { error: { statusCode: "INVALID_FIELD", message: unknownFieldMessage(type, unknown), fields: [unknown] } };
  }
  // `attributes` names the type. It is not a column.
  const fields = Object.fromEntries(Object.entries(record).filter(([key]) => key !== "attributes"));
  return { handler, fields };
};

const rolledBack = {
  statusCode: "ALL_OR_NONE_OPERATION_ROLLED_BACK",
  message: "Record rolled back because not all records were valid and the request was using AllOrNone header",
  fields: [] as string[],
};

export const handleCollections = (ctx: OrgContext, method: string, url: URL, bodyText: string): ApiResult | undefined => {
  if (!/\/composite\/sobjects\/?$/.test(url.pathname)) {
    return undefined;
  }
  if (method === "DELETE") {
    const raw = url.searchParams.get("ids");
    if (raw === null || raw.length === 0) {
      return apiError(400, "REQUIRED_FIELD_MISSING", "ids is required");
    }
    const ids = raw.split(",");
    ctx.requests.push({ method: "DELETE", resource: "seed", body: ids });
    const fault = ctx.faults.take({ method: "DELETE", resource: "seed", body: ids });
    if (fault !== undefined) {
      return fault;
    }
    if (ids.length > COLLECTIONS_MAX_RECORDS) {
      return apiError(
        400,
        "EXCEEDED_MAX_SIZE_REQUEST",
        `The maximum number of records in an sObject Collections request is ${COLLECTIONS_MAX_RECORDS}.`,
      );
    }
    return {
      status: 200,
      body: ids.map((id) => {
        const sobject = ctx.store.typeOf(id);
        return sobject !== undefined && ctx.store.remove(sobject, id)
          ? { id, success: true }
          : { id, success: false, errors: [{ statusCode: "ENTITY_IS_DELETED" }] };
      }),
    };
  }
  const body = JSON.parse(bodyText) as { allOrNone?: boolean; records?: SfRecord[] };
  ctx.requests.push({ method: "POST", resource: "seed", body });
  const fault = ctx.faults.take({ method: "POST", resource: "seed", body });
  if (fault !== undefined) {
    return fault;
  }
  const records = Array.isArray(body.records) ? body.records : [];
  if (records.length > COLLECTIONS_MAX_RECORDS) {
    return apiError(
      400,
      "EXCEEDED_MAX_SIZE_REQUEST",
      `The maximum number of records in an sObject Collections request is ${COLLECTIONS_MAX_RECORDS}.`,
    );
  }
  if (chunkCount(records) > COLLECTIONS_MAX_CHUNKS) {
    return apiError(
      400,
      "EXCEEDED_MAX_SIZE_REQUEST",
      `The maximum number of sObject type chunks in one sObject Collections request is ${COLLECTIONS_MAX_CHUNKS}.`,
    );
  }
  const targets = records.map((record) => collectionTarget(record, ctx));
  if (body.allOrNone === true && targets.some((target) => "error" in target)) {
    return {
      status: 200,
      body: targets.map((target) => ({
        success: false,
        errors: ["error" in target ? target.error : rolledBack],
      })),
    };
  }
  if (records.some((record) => record.Name === "Reject this fixture")) {
    return {
      status: 200,
      body: records.map((record) => ({
        success: false,
        errors: [
          record.Name === "Reject this fixture"
            ? {
                statusCode: "FIELD_CUSTOM_VALIDATION_EXCEPTION",
                message: `Fixture_Name rule refused ${String(record.Name)}`,
                fields: ["Name"],
              }
            : rolledBack,
        ],
      })),
    };
  }
  return {
    status: 200,
    body: targets.map((target) => {
      if ("error" in target) {
        return { success: false, errors: [target.error] };
      }
      const id = ctx.store.nextId(target.handler.idPrefix);
      ctx.seedRecords.add(target.handler.name, id, target.fields);
      return { id, success: true, errors: [] };
    }),
  };
};

interface Subrequest {
  readonly method?: string;
  readonly url?: string;
  readonly referenceId?: string;
  readonly body?: unknown;
}

const subrequestUrl = (subrequest: Subrequest): URL => new URL(subrequest.url ?? "", "http://127.0.0.1");

/** Query, QueryAll, and sObject Collections share one cap of five per Composite request. */
const subrequestKind = (pathname: string): "query" | "collections" | "other" => {
  if (isQueryPath(pathname)) {
    return "query";
  }
  if (/\/composite\/sobjects\/?$/.test(pathname)) {
    return "collections";
  }
  return "other";
};

const runSubrequest = (ctx: OrgContext, subrequest: Subrequest): ApiResult => {
  const method = subrequest.method ?? "GET";
  const path = subrequestUrl(subrequest);
  const kind = subrequestKind(path.pathname);
  if (kind === "query") {
    const soql = path.searchParams.get("q");
    return soql === null ? apiError(400, "MALFORMED_QUERY", "Missing q") : runQuery(ctx, soql);
  }
  if (kind === "collections") {
    return (
      handleCollections(ctx, method, path, subrequest.body === undefined ? "{}" : JSON.stringify(subrequest.body)) ??
      apiError(404, "NOT_FOUND", "The requested resource does not exist")
    );
  }
  const match = path.pathname.match(/\/sobjects\/(\w+)(?:\/([A-Za-z0-9]+))?$/);
  if (match?.[1] === undefined) {
    return apiError(404, "NOT_FOUND", `No route ${path.pathname}`);
  }
  const payload =
    subrequest.body !== null && typeof subrequest.body === "object" && !Array.isArray(subrequest.body)
      ? (subrequest.body as SfRecord)
      : undefined;
  return handleSObject(ctx, method, match[1], match[2], payload, path.pathname.includes("/tooling/"));
};

/** Everything a subrequest can write, so an `allOrNone` Composite can undo it. */
const checkpoint = (ctx: OrgContext): (() => void) => {
  const rows = ctx.store.snapshot();
  const secrets = new Map(ctx.auth.secrets);
  return () => {
    ctx.store.restore(rows);
    ctx.auth.secrets.clear();
    for (const [id, secret] of secrets) {
      ctx.auth.secrets.set(id, secret);
    }
  };
};

/**
 * Plain Composite resource: 25 subrequests, at most 5 queries or collections.
 * With `allOrNone`, the first failed subrequest rolls back the ones before it
 * and the rest are not run.
 */
export const handleComposite = (ctx: OrgContext, url: URL, bodyText: string): ApiResult | undefined => {
  if (!/\/composite\/?$/.test(url.pathname)) {
    return undefined;
  }
  const body = JSON.parse(bodyText) as { allOrNone?: boolean; compositeRequest?: Subrequest[] };
  const requests = Array.isArray(body.compositeRequest) ? body.compositeRequest : [];
  ctx.requests.push({ method: "POST", resource: "composite", body });
  const fault = ctx.faults.take({ method: "POST", resource: "composite", body });
  if (fault !== undefined) {
    return fault;
  }
  if (requests.length > COMPOSITE_MAX_SUBREQUESTS) {
    return limitError(`The maximum number of subrequests in a composite request is ${COMPOSITE_MAX_SUBREQUESTS}.`);
  }
  const heavy = requests.filter((subrequest) => subrequestKind(subrequestUrl(subrequest).pathname) !== "other").length;
  if (heavy > COMPOSITE_MAX_QUERY_SUBREQUESTS) {
    return limitError(
      `The maximum number of query or sObject Collections subrequests in a composite request is ${COMPOSITE_MAX_QUERY_SUBREQUESTS}.`,
    );
  }
  const rollBack = checkpoint(ctx);
  const results: ApiResult[] = [];
  let failedAt: number | undefined;
  for (const [index, subrequest] of requests.entries()) {
    const result = runSubrequest(ctx, subrequest);
    results.push(result);
    if (body.allOrNone === true && result.status >= 400) {
      rollBack();
      failedAt = index;
      break;
    }
  }
  const compositeResponse = requests.map((subrequest, index) => {
    const result = failedAt === undefined || index === failedAt ? results[index] : undefined;
    return {
      body: result === undefined ? [halted] : result.body,
      httpHeaders: {},
      httpStatusCode: result === undefined ? 400 : result.status,
      referenceId: subrequest.referenceId,
    };
  });
  return { status: 200, body: { compositeResponse } };
};
