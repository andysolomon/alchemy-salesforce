import { afterEach, describe, expect, it } from "vitest";
import { GRAPH_MAX_DEPTH, GRAPH_MAX_NODES } from "./mock-org/limits.js";
import { MockSoqlError, parseSoql } from "./mock-org/soql.js";
import { startMockOrg, TEST_TOKEN, type MockOrg } from "./mock-org.js";

const auth = { Authorization: `Bearer ${TEST_TOKEN}` };

const post = (org: MockOrg, path: string, body: unknown) =>
  fetch(`${org.url}${path}`, {
    method: "POST",
    headers: { ...auth, "content-type": "application/json" },
    body: JSON.stringify(body),
  });

describe("mock org", () => {
  let org: MockOrg;

  afterEach(async () => {
    await org?.close();
  });

  it("parses the SOQL the providers send and rejects unsupported syntax", () => {
    expect(parseSoql("SELECT Id FROM User WHERE Username = 'ada@example.com'").where).toEqual([
      { op: "=", field: "Username", value: "ada@example.com" },
    ]);
    expect(
      parseSoql("SELECT Id FROM PermissionSet WHERE Name = 'A' AND IsOwnedByProfile = false AND NamespacePrefix = null")
        .where,
    ).toEqual([
      { op: "=", field: "Name", value: "A" },
      { op: "=", field: "IsOwnedByProfile", value: false },
      { op: "=", field: "NamespacePrefix", value: null },
    ]);
    const listed = parseSoql("SELECT COUNT() FROM Account WHERE Name != 'A' AND Name IN ('B', 'C') AND Name LIKE 'b%'");
    expect(listed.count).toBe(true);
    expect(listed.where.map((predicate) => predicate.op)).toEqual(["!=", "IN", "LIKE"]);
    expect(parseSoql("SELECT Id FROM Account ORDER BY Name DESC LIMIT 2").orderBy).toEqual([
      { field: "Name", direction: "DESC" },
    ]);
    expect(() => parseSoql("SELECT Id FROM Account WHERE Name = 'A' OR Name = 'B'")).toThrow(MockSoqlError);
    expect(() => parseSoql("SELECT Id FROM Account WHERE Name = 'A' OR Name = 'B'")).toThrow(/does not support OR/);
    expect(() => parseSoql("SELECT COUNT(Id) FROM Account")).toThrow(/only supports COUNT\(\)/);
  });

  it("filters, orders, and counts rows, including relationship fields", async () => {
    org = await startMockOrg();
    org.seedUser("ada@example.com");
    org.seedUser("grace@example.com");
    const permissionSetId = org.seedPermissionSet("Example_Access");
    const ada = org.list("User").find((row) => row.Username === "ada@example.com");
    org.seedAssignment(String(ada?.Id), permissionSetId);

    const related = await fetch(
      `${org.url}/services/data/v68.0/query?q=${encodeURIComponent(
        "SELECT Id FROM PermissionSetAssignment WHERE Assignee.Username = 'ada@example.com' " +
          "AND PermissionSet.Name = 'Example_Access'",
      )}`,
      { headers: auth },
    );
    const relatedBody = (await related.json()) as { records: { Id: string }[] };
    expect(related.status).toBe(200);
    expect(relatedBody.records).toHaveLength(1);

    const ordered = await fetch(
      `${org.url}/services/data/v68.0/query?q=${encodeURIComponent(
        "SELECT Id, Username FROM User WHERE Username LIKE '%example.com' " +
          "AND Username != 'ada@example.com' " +
          "AND Username IN ('ada@example.com', 'grace@example.com') ORDER BY Username DESC",
      )}`,
      { headers: auth },
    );
    const orderedBody = (await ordered.json()) as { records: { Username: string }[] };
    expect(orderedBody.records.map((row) => row.Username)).toEqual(["grace@example.com"]);

    const counted = await fetch(
      `${org.url}/services/data/v68.0/query?q=${encodeURIComponent("SELECT COUNT() FROM User")}`,
      { headers: auth },
    );
    expect(await counted.json()).toMatchObject({ totalSize: 2, done: true, records: [] });

    const malformed = await fetch(
      `${org.url}/services/data/v68.0/query?q=${encodeURIComponent(
        "SELECT Id FROM User WHERE Username = 'a' OR Name = 'b'",
      )}`,
      { headers: auth },
    );
    expect(malformed.status).toBe(400);
    expect(await malformed.json()).toEqual([
      expect.objectContaining({
        errorCode: "MALFORMED_QUERY",
        message: expect.stringContaining("does not support OR"),
      }),
    ]);
  });

  it("rejects unknown fields and unknown sObjects with Salesforce error codes", async () => {
    org = await startMockOrg();
    const created = await post(org, "/services/data/v68.0/sobjects/CspTrustedSite", {
      DeveloperName: "Preview",
      MasterLabel: "Preview",
      EndpointUrl: "https://preview.example",
      IsApplicableToConnectSrc: true,
      NotAField: true,
    });
    expect(created.status).toBe(400);
    expect(await created.json()).toEqual([
      {
        errorCode: "INVALID_FIELD",
        message: "No such column 'NotAField' on sobject of type CspTrustedSite",
      },
    ]);
    expect(org.sites()).toHaveLength(0);

    const missing = await fetch(`${org.url}/services/data/v68.0/sobjects/Widget__c/abc`, { headers: auth });
    expect(missing.status).toBe(404);
    expect(await missing.json()).toEqual([
      expect.objectContaining({ errorCode: "NOT_FOUND" }),
    ]);

    const queried = await fetch(
      `${org.url}/services/data/v68.0/query?q=${encodeURIComponent("SELECT Id FROM Widget__c")}`,
      { headers: auth },
    );
    expect(queried.status).toBe(400);
    expect(await queried.json()).toEqual([
      { errorCode: "INVALID_TYPE", message: "sObject type 'Widget__c' is not supported." },
    ]);
  });

  it("fails the next matching request and then succeeds", async () => {
    org = await startMockOrg();
    org.failNext({
      method: "POST",
      sobject: "Account",
      errorCode: "UNABLE_TO_LOCK_ROW",
      message: "unable to obtain exclusive access",
      times: 1,
    });
    const first = await post(org, "/services/data/v68.0/sobjects/Account", { Name: "One" });
    expect(first.status).toBe(400);
    expect(await first.json()).toEqual([
      { errorCode: "UNABLE_TO_LOCK_ROW", message: "unable to obtain exclusive access" },
    ]);
    const second = await post(org, "/services/data/v68.0/sobjects/Account", { Name: "Two" });
    expect(second.status).toBe(201);
    expect(org.list("Account")).toHaveLength(1);
  });

  it("enforces composite graph, collections, and composite subrequest limits", async () => {
    org = await startMockOrg();
    const node = (index: number, parent?: number) => ({
      referenceId: `r${index}`,
      method: "POST",
      url: "/services/data/v68.0/sobjects/Account",
      body: parent === undefined ? { Name: `n${index}` } : { Name: `n${index}`, ParentId: `@{r${parent}.id}` },
    });
    const chain = (length: number) => [
      node(0),
      ...Array.from({ length: length - 1 }, (_, index) => node(index + 1, index)),
    ];

    const deep = await post(org, "/services/data/v68.0/composite/graph", {
      graphs: [{ graphId: "deep", compositeRequest: chain(GRAPH_MAX_DEPTH + 1) }],
    });
    expect(deep.status).toBe(400);
    expect(await deep.json()).toEqual([
      expect.objectContaining({
        errorCode: "COMPOSITE_LIMIT_EXCEEDED",
        message: expect.stringContaining(String(GRAPH_MAX_DEPTH)),
      }),
    ]);

    const wide = await post(org, "/services/data/v68.0/composite/graph", {
      graphs: [
        {
          graphId: "wide",
          compositeRequest: Array.from({ length: GRAPH_MAX_NODES + 1 }, (_, index) => node(index)),
        },
      ],
    });
    expect(wide.status).toBe(400);
    expect(JSON.stringify(await wide.json())).toContain(String(GRAPH_MAX_NODES));

    const accepted = await post(org, "/services/data/v68.0/composite/graph", {
      graphs: [{ graphId: "ok", compositeRequest: chain(GRAPH_MAX_DEPTH) }],
    });
    expect(accepted.status).toBe(200);
    const acceptedBody = (await accepted.json()) as { graphs: { isSuccessful: boolean }[] };
    expect(acceptedBody.graphs[0]?.isSuccessful).toBe(true);
    expect(org.seedRecords.size).toBe(GRAPH_MAX_DEPTH);

    const distinct = await post(org, "/services/data/v68.0/composite/graph", {
      graphs: [
        {
          graphId: "types",
          compositeRequest: Array.from({ length: 16 }, (_, index) => ({
            referenceId: `t${index}`,
            method: "POST",
            url: `/services/data/v68.0/sobjects/Type${index}__c`,
            body: { Name: "x" },
          })),
        },
      ],
    });
    expect(distinct.status).toBe(400);
    expect(JSON.stringify(await distinct.json())).toContain("different nodes");

    org.seedRecords.clear();
    const tooMany = await post(org, "/services/data/v68.0/composite/sobjects", {
      allOrNone: true,
      records: Array.from({ length: 201 }, (_, index) => ({ attributes: { type: "Account" }, Name: `A${index}` })),
    });
    expect(tooMany.status).toBe(400);
    expect(await tooMany.json()).toEqual([
      expect.objectContaining({ errorCode: "EXCEEDED_MAX_SIZE_REQUEST" }),
    ]);
    expect(org.seedRecords.size).toBe(0);

    const batch = await post(org, "/services/data/v68.0/composite/sobjects", {
      allOrNone: true,
      records: Array.from({ length: 200 }, (_, index) => ({ attributes: { type: "Account" }, Name: `B${index}` })),
    });
    expect(batch.status).toBe(200);
    expect(org.seedRecords.size).toBe(200);

    const subrequests = Array.from({ length: 26 }, (_, index) => ({
      method: "GET",
      url: `/services/data/v68.0/sobjects/Account/${index}`,
      referenceId: `s${index}`,
    }));
    const composite = await post(org, "/services/data/v68.0/composite", { compositeRequest: subrequests });
    expect(composite.status).toBe(400);
    expect(JSON.stringify(await composite.json())).toContain("25");

    const queries = Array.from({ length: 6 }, (_, index) => ({
      method: "GET",
      url: `/services/data/v68.0/query?q=${encodeURIComponent("SELECT Id FROM Account")}`,
      referenceId: `q${index}`,
    }));
    const heavy = await post(org, "/services/data/v68.0/composite", { compositeRequest: queries });
    expect(heavy.status).toBe(400);
    expect(JSON.stringify(await heavy.json())).toContain("5");
  });

  const query = async (org: MockOrg, soql: string) => {
    const response = await fetch(`${org.url}/services/data/v68.0/query?q=${encodeURIComponent(soql)}`, {
      headers: auth,
    });
    return (await response.json()) as { totalSize: number; records: Record<string, unknown>[] };
  };

  const account = (referenceId: string, body: Record<string, unknown>) => ({
    referenceId,
    method: "POST",
    url: "/services/data/v68.0/sobjects/Account",
    body,
  });

  it("shows records created through Collections and Graph to SOQL", async () => {
    org = await startMockOrg();
    const created = await post(org, "/services/data/v68.0/composite/sobjects", {
      allOrNone: true,
      records: [{ attributes: { type: "Account" }, Name: "From collections" }],
    });
    const [{ id }] = (await created.json()) as [{ id: string }];
    await post(org, "/services/data/v68.0/composite/graph", {
      graphs: [{ graphId: "g", compositeRequest: [account("parent", { Name: "From graph" })] }],
    });

    const rows = await query(org, "SELECT Id, Name FROM Account ORDER BY Name");
    expect(rows.records.map((row) => row.Name)).toEqual(["From collections", "From graph"]);
    expect(rows.records[0]?.Id).toBe(id);
    expect(org.seedRecords.get(id)).toEqual({ Id: id, Name: "From collections" });
    expect(org.list("Account")).toHaveLength(2);

    const removed = await fetch(`${org.url}/services/data/v68.0/composite/sobjects?ids=${id}`, {
      method: "DELETE",
      headers: auth,
    });
    expect(await removed.json()).toEqual([{ id, success: true }]);
    expect((await query(org, "SELECT Id FROM Account")).totalSize).toBe(1);
    expect(org.seedRecords.has(id)).toBe(false);
  });

  it("counts graph depth through any valid reference ID and resolves it", async () => {
    org = await startMockOrg();
    const chain = (length: number) =>
      Array.from({ length }, (_, index) =>
        account(
          `account_${index}`,
          index === 0 ? { Name: "n0" } : { Name: `n${index}`, ParentId: `@{account_${index - 1}.id}` },
        ),
      );

    const deep = await post(org, "/services/data/v68.0/composite/graph", {
      graphs: [{ graphId: "deep", compositeRequest: chain(GRAPH_MAX_DEPTH + 1) }],
    });
    expect(deep.status).toBe(400);
    expect(await deep.json()).toEqual([expect.objectContaining({ errorCode: "COMPOSITE_LIMIT_EXCEEDED" })]);
    expect(org.list("Account")).toHaveLength(0);

    const accepted = await post(org, "/services/data/v68.0/composite/graph", {
      graphs: [{ graphId: "ok", compositeRequest: chain(2) }],
    });
    expect(accepted.status).toBe(200);
    const [parent, child] = (await query(org, "SELECT Id, ParentId FROM Account ORDER BY Name")).records;
    expect(child?.ParentId).toBe(parent?.Id);
  });

  it("stores nothing when a graph reference does not resolve", async () => {
    org = await startMockOrg();
    const response = await post(org, "/services/data/v68.0/composite/graph", {
      graphs: [
        {
          graphId: "broken",
          compositeRequest: [account("r0", { Name: "Parent" }), account("r1", { Name: "Child", ParentId: "@{r9.id}" })],
        },
        { graphId: "fine", compositeRequest: [account("r0", { Name: "Other graph" })] },
      ],
    });
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      graphs: {
        isSuccessful: boolean;
        graphResponse: { compositeResponse: { referenceId: string; httpStatusCode: number; body: unknown }[] };
      }[];
    };
    expect(body.graphs.map((graph) => graph.isSuccessful)).toEqual([false, true]);
    expect(body.graphs[0]?.graphResponse.compositeResponse).toEqual([
      {
        referenceId: "r0",
        httpStatusCode: 400,
        body: [expect.objectContaining({ errorCode: "PROCESSING_HALTED" })],
      },
      {
        referenceId: "r1",
        httpStatusCode: 400,
        body: [
          {
            errorCode: "PROCESSING_HALTED",
            message: "Invalid reference specified. No value for r9.id found in r9.",
          },
        ],
      },
    ]);
    expect(org.list("Account").map((row) => row.Name)).toEqual(["Other graph"]);
  });

  it("rolls back an allOrNone Composite request when a subrequest fails", async () => {
    org = await startMockOrg();
    const compositeRequest = [
      account("good", { Name: "Kept only without allOrNone" }),
      account("bad", { Name: "Bad", NotAField: true }),
      account("after", { Name: "Never run under allOrNone" }),
    ];

    const atomic = await post(org, "/services/data/v68.0/composite", { allOrNone: true, compositeRequest });
    expect(atomic.status).toBe(200);
    const atomicBody = (await atomic.json()) as {
      compositeResponse: { referenceId: string; httpStatusCode: number; body: { errorCode: string }[] }[];
    };
    expect(
      atomicBody.compositeResponse.map((entry) => [entry.referenceId, entry.httpStatusCode, entry.body[0]?.errorCode]),
    ).toEqual([
      ["good", 400, "PROCESSING_HALTED"],
      ["bad", 400, "INVALID_FIELD"],
      ["after", 400, "PROCESSING_HALTED"],
    ]);
    expect(org.list("Account")).toHaveLength(0);

    const partial = await post(org, "/services/data/v68.0/composite", { compositeRequest });
    const partialBody = (await partial.json()) as { compositeResponse: { httpStatusCode: number }[] };
    expect(partialBody.compositeResponse.map((entry) => entry.httpStatusCode)).toEqual([201, 400, 201]);
    expect(org.list("Account")).toHaveLength(2);
  });

  it("counts QueryAll toward the Composite query limit and runs it", async () => {
    org = await startMockOrg();
    org.seed("Account", { Name: "Existing" });
    const queryAll = (count: number) =>
      Array.from({ length: count }, (_, index) => ({
        method: "GET",
        url: `/services/data/v68.0/queryAll?q=${encodeURIComponent("SELECT Id FROM Account")}`,
        referenceId: `q${index}`,
      }));

    const heavy = await post(org, "/services/data/v68.0/composite", { compositeRequest: queryAll(6) });
    expect(heavy.status).toBe(400);
    expect(await heavy.json()).toEqual([expect.objectContaining({ errorCode: "COMPOSITE_LIMIT_EXCEEDED" })]);

    const allowed = await post(org, "/services/data/v68.0/composite", { compositeRequest: queryAll(5) });
    expect(allowed.status).toBe(200);
    const body = (await allowed.json()) as {
      compositeResponse: { httpStatusCode: number; body: { totalSize: number } }[];
    };
    expect(body.compositeResponse.map((entry) => [entry.httpStatusCode, entry.body.totalSize])).toEqual(
      Array.from({ length: 5 }, () => [200, 1]),
    );
  });
});
