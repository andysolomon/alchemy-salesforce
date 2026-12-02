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
import { runQuery } from "./query.js";
import { handleSObject } from "./rest-sobjects.js";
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

const REFERENCE = /^@\{(r\d+)\.id\}$/;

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

const resolveValue = (value: unknown, refs: ReadonlyMap<string, string>): unknown => {
  if (typeof value === "string") {
    const ref = REFERENCE.exec(value);
    if (ref?.[1] !== undefined) {
      const id = refs.get(ref[1]);
      if (id === undefined) {
        throw new Error("Unresolved graph reference");
      }
      return id;
    }
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((entry) => resolveValue(entry, refs));
  }
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(Object.entries(value as SfRecord).map(([key, entry]) => [key, resolveValue(entry, refs)]));
  }
  return value;
};

const halted = {
  errorCode: "PROCESSING_HALTED",
  message: "The transaction was rolled back since another operation in the same transaction failed.",
};

const graphNodeError = (node: GraphNode, ctx: OrgContext): { errorCode: string; message: string; fields?: string[] } | undefined => {
  const type = sobjectInUrl(node.url);
  if (type === undefined) {
    return { errorCode: "NOT_FOUND", message: "The requested resource does not exist" };
  }
  const handler = ctx.handlers.get(type);
  if (handler === undefined) {
    return { errorCode: "INVALID_TYPE", message: `sObject type '${type}' is not supported.` };
  }
  if (node.body?.Name === "Reject this fixture") {
    return {
      errorCode: "FIELD_CUSTOM_VALIDATION_EXCEPTION",
      message: `Fixture_Name rule refused ${String(node.body.Name)}`,
    };
  }
  if (node.body !== undefined) {
    const unknown = firstUnknownField(handler.fields, node.body, handler.allowCustomFields === true);
    if (unknown !== undefined) {
      return { errorCode: "INVALID_FIELD", message: unknownFieldMessage(type, unknown), fields: [unknown] };
    }
  }
  return undefined;
};

const executeGraph = (ctx: OrgContext, graph: GraphRequest): Record<string, unknown> => {
  const nodes = graph.compositeRequest ?? [];
  const graphId = typeof graph.graphId === "string" ? graph.graphId : "seed";
  const problem = nodes
    .map((node) => ({ node, error: graphNodeError(node, ctx) }))
    .find((entry) => entry.error !== undefined);
  if (problem !== undefined) {
    return {
      graphId,
      isSuccessful: false,
      graphResponse: {
        compositeResponse: nodes.map((node) => ({
          referenceId: node.referenceId,
          httpStatusCode: 400,
          body: [node === problem.node ? problem.error : halted],
        })),
      },
    };
  }
  const refs = new Map<string, string>();
  const replies = nodes.map((node) => {
    const fields = resolveValue(node.body ?? {}, refs) as SfRecord;
    const id = ctx.nextSeedId();
    ctx.seedRecords.set(id, fields);
    if (node.referenceId !== undefined) {
      refs.set(node.referenceId, id);
    }
    return { referenceId: node.referenceId, body: { id }, httpStatusCode: 201 };
  });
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

const collectionError = (record: SfRecord, ctx: OrgContext): ItemError | undefined => {
  if (record.Name === "Reject this fixture") {
    return {
      statusCode: "FIELD_CUSTOM_VALIDATION_EXCEPTION",
      message: `Fixture_Name rule refused ${String(record.Name)}`,
      fields: ["Name"],
    };
  }
  const type = recordType(record);
  if (type === undefined) {
    return { statusCode: "INVALID_INPUT", message: "Each record needs an attributes type.", fields: [] };
  }
  const handler = ctx.handlers.get(type);
  if (handler === undefined) {
    return { statusCode: "INVALID_TYPE", message: `sObject type '${type}' is not supported.`, fields: [] };
  }
  const unknown = firstUnknownField(handler.fields, record, handler.allowCustomFields === true);
  if (unknown !== undefined) {
    return { statusCode: "INVALID_FIELD", message: unknownFieldMessage(type, unknown), fields: [unknown] };
  }
  return undefined;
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
      body: ids.map((id) =>
        ctx.seedRecords.delete(id)
          ? { id, success: true }
          : { id, success: false, errors: [{ statusCode: "ENTITY_IS_DELETED" }] },
      ),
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
  const errors = records.map((record) => collectionError(record, ctx));
  const failed = errors.findIndex((error) => error !== undefined);
  if (failed >= 0 && body.allOrNone === true) {
    return {
      status: 200,
      body: errors.map((error) => ({
        success: false,
        errors: [error ?? rolledBack],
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
    body: records.map((record, index) => {
      const error = errors[index];
      if (error !== undefined) {
        return { success: false, errors: [error] };
      }
      const id = ctx.nextSeedId();
      ctx.seedRecords.set(id, record);
      return { id, success: true, errors: [] };
    }),
  };
};

const subrequestKind = (url: string): "query" | "collections" | "other" => {
  if (/\/query\/?$/i.test(url.split("?")[0] ?? url) || url.includes("/query?")) {
    return "query";
  }
  if (url.includes("/composite/sobjects")) {
    return "collections";
  }
  return "other";
};

interface Subrequest {
  readonly method?: string;
  readonly url?: string;
  readonly referenceId?: string;
  readonly body?: unknown;
}

/** Plain Composite resource: 25 subrequests, at most 5 queries or collections. */
export const handleComposite = (ctx: OrgContext, url: URL, bodyText: string): ApiResult | undefined => {
  if (!/\/composite\/?$/.test(url.pathname)) {
    return undefined;
  }
  const body = JSON.parse(bodyText) as { compositeRequest?: Subrequest[] };
  const requests = Array.isArray(body.compositeRequest) ? body.compositeRequest : [];
  ctx.requests.push({ method: "POST", resource: "composite", body });
  const fault = ctx.faults.take({ method: "POST", resource: "composite", body });
  if (fault !== undefined) {
    return fault;
  }
  if (requests.length > COMPOSITE_MAX_SUBREQUESTS) {
    return limitError(`The maximum number of subrequests in a composite request is ${COMPOSITE_MAX_SUBREQUESTS}.`);
  }
  const heavy = requests.filter((subrequest) => subrequestKind(subrequest.url ?? "") !== "other").length;
  if (heavy > COMPOSITE_MAX_QUERY_SUBREQUESTS) {
    return limitError(
      `The maximum number of query or sObject Collections subrequests in a composite request is ${COMPOSITE_MAX_QUERY_SUBREQUESTS}.`,
    );
  }
  const compositeResponse = requests.map((subrequest) => {
    const method = subrequest.method ?? "GET";
    const target = subrequest.url ?? "";
    const path = target.startsWith("http") ? new URL(target) : new URL(target, "http://127.0.0.1");
    let result: ApiResult;
    const kind = subrequestKind(target);
    if (kind === "query") {
      const soql = path.searchParams.get("q");
      result =
        soql === null
          ? apiError(400, "MALFORMED_QUERY", "Missing q")
          : runQuery(ctx, soql);
    } else if (kind === "collections") {
      result =
        handleCollections(
          ctx,
          method,
          path,
          subrequest.body === undefined ? "{}" : JSON.stringify(subrequest.body),
        ) ?? apiError(404, "NOT_FOUND", "The requested resource does not exist");
    } else {
      const match = path.pathname.match(/\/sobjects\/(\w+)(?:\/([A-Za-z0-9]+))?$/);
      if (match?.[1] === undefined) {
        result = apiError(404, "NOT_FOUND", `No route ${path.pathname}`);
      } else {
        const payload =
          subrequest.body !== null && typeof subrequest.body === "object" && !Array.isArray(subrequest.body)
            ? (subrequest.body as SfRecord)
            : undefined;
        result = handleSObject(ctx, method, match[1], match[2], payload, path.pathname.includes("/tooling/"));
      }
    }
    return {
      body: result.body,
      httpHeaders: {},
      httpStatusCode: result.status,
      referenceId: subrequest.referenceId,
    };
  });
  return { status: 200, body: { compositeResponse } };
};
