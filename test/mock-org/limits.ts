/**
 * Salesforce REST limits this mock enforces.
 *
 * Composite Graph (current REST API guide; these caps are the same ones API 68
 * clients hit). A node with no parents is depth 1. Another node's depth is the
 * number of edges on the longest path from a depth-1 node, plus one.
 * https://developer.salesforce.com/docs/atlas.en-us.api_rest.meta/api_rest/resources_composite_graph_limits.htm
 *
 * sObject Collections create and delete accept up to 200 records. A create
 * that mixes types is processed in chunks, at most 10 chunks per request.
 * https://developer.salesforce.com/docs/atlas.en-us.api_rest.meta/api_rest/resources_composite_sobjects_collections_create.htm
 * https://developer.salesforce.com/docs/atlas.en-us.api_rest.meta/api_rest/resources_composite_sobjects_collections_delete.htm
 *
 * A Composite request (not a graph) allows 25 subrequests, of which at most 5
 * may be Query, QueryAll, or sObject Collections.
 * https://developer.salesforce.com/docs/atlas.en-us.api_rest.meta/api_rest/resources_composite_composite_post.htm
 */
export const GRAPH_MAX_NODES = 500;
export const GRAPH_MAX_DEPTH = 15;
export const GRAPH_MAX_GRAPHS = 75;
/** Distinct (HTTP method, API version, sObject type) pairs in one payload. */
export const GRAPH_MAX_DISTINCT_NODES = 15;

export const COLLECTIONS_MAX_RECORDS = 200;
export const COLLECTIONS_MAX_CHUNKS = 10;

export const COMPOSITE_MAX_SUBREQUESTS = 25;
export const COMPOSITE_MAX_QUERY_SUBREQUESTS = 5;
