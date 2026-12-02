import * as Test from "@alchemy.run/test/Vitest";
import { afterAll, beforeAll, beforeEach, expect } from "vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Salesforce from "../src/salesforce/index.js";
import { clearConnectionCache } from "../src/salesforce/connection.js";
import { clearDataSeedPlans } from "../src/salesforce/DataSeed.js";
import {
  COLLECTION_MAX_RECORDS,
  GRAPH_MAX_DEPTH,
  GRAPH_MAX_NODES,
} from "../src/salesforce/recipe.js";
import { bindMockOrg } from "./harness.js";
import { TEST_TOKEN, type MockOrg } from "./mock-org.js";

const { test } = Test.make({ providers: Salesforce.providers() });

let org: MockOrg;

beforeAll(async () => {
  org = await bindMockOrg();
});

afterAll(async () => {
  await org.close();
});

beforeEach(() => {
  org.reset();
  clearDataSeedPlans();
  delete process.env.SF_ORG_CREDENTIALS;
  clearConnectionCache();
  org.setOrganization({ isSandbox: true, trialExpirationDate: "2026-12-31" });
});

const SECRET = "Acme Confidential Ltd";

const sample = (name: string) =>
  Effect.gen(function* () {
    return yield* Salesforce.DataSeed("Sample", {
      seed: 7,
      recipe: {
        Account: {
          count: 2,
          fields: {
            Name: (index) => (index === 0 ? name : "Public Co"),
            BillingCity: Salesforce.fake("location.city"),
          },
        },
        Contact: {
          count: 2,
          fields: {
            LastName: Salesforce.fake("person.lastName"),
            Email: Salesforce.fake("internet.email"),
            AccountId: Salesforce.ref("Account"),
          },
        },
        Opportunity: {
          count: 2,
          fields: {
            Name: Salesforce.fake("commerce.productName"),
            StageName: "Prospecting",
            CloseDate: Salesforce.fake("date.soon", { days: 30 }),
            AccountId: Salesforce.ref("Account"),
          },
        },
      },
    });
  });

const persistedText = (planned: {
  readonly resources: Record<string, { state?: unknown; props?: unknown }>;
}): string =>
  Object.values(planned.resources)
    .map((resource) => JSON.stringify({ props: resource.props, state: resource.state }))
    .join("\n");

const writes = () => org.requests.filter((request) => request.method !== "GET");

const pointAlias = (alias: string) => {
  process.env.SF_ORG_CREDENTIALS = JSON.stringify({
    [alias]: { instanceUrl: org.url, accessToken: TEST_TOKEN },
  });
  clearConnectionCache();
};

test.provider("seeds records, plans a no-op, and keeps field values out of state", (stack) =>
  Effect.gen(function* () {
    const provider = yield* Salesforce.DataSeed.Provider;
    expect(provider.nuke?.skip).toBe(true);
    expect(yield* provider.list()).toEqual([]);

    const created = yield* stack.deploy(sample(SECRET));
    expect(created.recipeHash).toMatch(/^[0-9a-f]{64}$/);
    expect(created.seed).toBe(7);
    expect(created.counts).toEqual([
      { sobject: "Account", count: 2 },
      { sobject: "Contact", count: 2 },
      { sobject: "Opportunity", count: 2 },
    ]);
    expect(created.recordIds.map((group) => group.sobject)).toEqual(["Account", "Contact", "Opportunity"]);
    expect(JSON.stringify(created)).not.toContain(SECRET);
    expect(JSON.stringify(created)).not.toContain("Public Co");

    const graphs = org.requests.filter((request) => request.resource === "composite-graph");
    expect(graphs).toHaveLength(1);
    const graphBody = graphs[0]?.body as {
      graphs: Array<{
        compositeRequest: Array<{ referenceId: string; url: string; body: Record<string, unknown> }>;
      }>;
    };
    const parts = graphBody.graphs[0]?.compositeRequest ?? [];
    const accounts = parts.filter((part) => part.url.endsWith("/Account"));
    const contacts = parts.filter((part) => part.url.endsWith("/Contact"));
    const opportunities = parts.filter((part) => part.url.endsWith("/Opportunity"));
    expect(contacts[0]?.body.AccountId).toBe(`@{${accounts[0]?.referenceId}.id}`);
    expect(contacts[1]?.body.AccountId).toBe(`@{${accounts[1]?.referenceId}.id}`);
    expect(opportunities[0]?.body.AccountId).toBe(`@{${accounts[0]?.referenceId}.id}`);
    expect(opportunities[0]?.body.CloseDate).toMatch(/^\d{4}-\d{2}-\d{2}$/);

    const storedAccounts = org.dataRecords("Account");
    const storedContacts = org.dataRecords("Contact");
    expect(storedAccounts.map((record) => record.Name)).toEqual([SECRET, "Public Co"]);
    expect(storedContacts[0]?.AccountId).toBe(storedAccounts[0]?.Id);
    expect(storedContacts[1]?.AccountId).toBe(storedAccounts[1]?.Id);
    expect(org.dataRecords("Opportunity")[0]?.AccountId).toBe(storedAccounts[0]?.Id);

    const before = org.requests.length;
    const planned = yield* stack.plan(sample(SECRET));
    expect(Object.values(planned.resources).every((resource) => resource.action === "noop")).toBe(true);
    expect(org.requests.slice(before).every((request) => request.method === "GET")).toBe(true);
    expect(persistedText(planned)).not.toContain(SECRET);
    expect(persistedText(planned)).not.toContain("Public Co");

    yield* stack.deploy(sample(SECRET));
    expect(org.requests.filter((request) => request.resource === "composite-graph")).toHaveLength(1);
    expect(writes().filter((request) => request.method === "POST")).toHaveLength(1);
  }),
);

test.provider("deletes tracked rows and reseeds when the recipe changes", (stack) =>
  Effect.gen(function* () {
    yield* stack.deploy(sample(SECRET));
    const firstIds = org.dataRecords("Account").map((record) => record.Id);

    const updated = yield* stack.deploy(sample("Other Account Name"));
    const nextIds = org.dataRecords("Account").map((record) => record.Id);
    expect(nextIds).toHaveLength(2);
    for (const id of firstIds) {
      expect(nextIds).not.toContain(id);
    }
    expect(updated.recordIds[0]?.ids).toEqual(nextIds);
    expect(
      org.requests.some((request) => request.method === "DELETE" && request.resource === "composite-sobjects"),
    ).toBe(true);
    expect(org.dataRecords("Account").map((record) => record.Name)).toEqual(["Other Account Name", "Public Co"]);
    expect(JSON.stringify(updated)).not.toContain("Other Account Name");

    yield* stack.destroy();
    expect(org.dataRecords("Account")).toHaveLength(0);
    expect(org.dataRecords("Contact")).toHaveLength(0);
    expect(org.dataRecords("Opportunity")).toHaveLength(0);
  }),
);

test.provider("treats a deleted scratch org and already-removed rows as gone", (stack) =>
  Effect.gen(function* () {
    yield* stack.deploy(sample(SECRET));
    org.clearDataRecords();
    yield* stack.destroy();
    expect(org.dataRecords("Account")).toHaveLength(0);
  }),
);

test.provider("destroy succeeds when the scratch org is already gone", (stack) =>
  Effect.gen(function* () {
    yield* stack.deploy(sample(SECRET));
    org.setOrgGone(true);
    yield* stack.destroy();
  }),
);

test.provider("chunks composite graphs and falls back to collections", (stack) =>
  Effect.gen(function* () {
    yield* stack.deploy(
      Effect.gen(function* () {
        return yield* Salesforce.DataSeed("Bulk", {
          seed: 1,
          recipe: {
            Account: {
              count: GRAPH_MAX_NODES + 1,
              fields: { Name: Salesforce.fake("company.name") },
            },
          },
        });
      }),
    );
    const graphs = org.requests.filter((request) => request.resource === "composite-graph");
    expect(graphs).toHaveLength(2);
    const sizes = graphs.map((request) => {
      const body = request.body as { graphs: Array<{ compositeRequest: unknown[] }> };
      return body.graphs[0]?.compositeRequest.length;
    });
    expect(sizes).toEqual([GRAPH_MAX_NODES, 1]);
    expect(
      org.requests.filter((request) => request.resource === "composite-sobjects" && request.method === "POST"),
    ).toHaveLength(0);
    expect(org.dataRecords("Account")).toHaveLength(GRAPH_MAX_NODES + 1);

    org.reset();
    clearDataSeedPlans();
    org.setOrganization({ isSandbox: true, trialExpirationDate: "2026-12-31" });
    yield* stack.destroy();
  }),
);

test.provider("inserts an oversized reference graph with sObject Collections", (stack) =>
  Effect.gen(function* () {
    yield* stack.deploy(
      Effect.gen(function* () {
        return yield* Salesforce.DataSeed("Star", {
          seed: 3,
          recipe: {
            Account: { count: 1, fields: { Name: "Parent" } },
            Contact: {
              count: GRAPH_MAX_NODES,
              fields: {
                LastName: Salesforce.fake("person.lastName"),
                AccountId: Salesforce.ref("Account"),
              },
            },
          },
        });
      }),
    );
    expect(org.requests.filter((request) => request.resource === "composite-graph")).toHaveLength(0);
    const creates = org.requests.filter(
      (request) => request.resource === "composite-sobjects" && request.method === "POST",
    );
    expect(creates.map((request) => (request.body as { records: unknown[] }).records.length)).toEqual([
      1,
      COLLECTION_MAX_RECORDS,
      COLLECTION_MAX_RECORDS,
      GRAPH_MAX_NODES - 2 * COLLECTION_MAX_RECORDS,
    ]);
    const accountId = org.dataRecords("Account")[0]?.Id;
    const firstContact = (creates[1]?.body as { records: Array<{ AccountId?: string }> }).records[0];
    expect(firstContact?.AccountId).toBe(accountId);
    expect(String(firstContact?.AccountId)).not.toContain("@{");
    expect(org.dataRecords("Contact").every((record) => record.AccountId === accountId)).toBe(true);

    org.reset();
    clearDataSeedPlans();
    org.setOrganization({ isSandbox: true, trialExpirationDate: "2026-12-31" });

    yield* stack.deploy(
      Effect.gen(function* () {
        return yield* Salesforce.DataSeed("Chain", {
          seed: 4,
          recipe: {
            Account: {
              count: GRAPH_MAX_DEPTH + 1,
              fields: {
                Name: (index) => `Node ${index}`,
                ParentId: (index) => (index === 0 ? null : Salesforce.ref("Account", index - 1)),
              },
            },
          },
        });
      }),
    );
    const chainPosts = org.requests.filter(
      (request) => request.resource === "composite-sobjects" && request.method === "POST",
    );
    expect(chainPosts).toHaveLength(GRAPH_MAX_DEPTH + 1);
    const chain = org.dataRecords("Account");
    expect(chain).toHaveLength(GRAPH_MAX_DEPTH + 1);
    expect(chain[0]?.ParentId).toBeUndefined();
    for (let index = 1; index < chain.length; index += 1) {
      expect(chain[index]?.ParentId).toBe(chain[index - 1]?.Id);
      const body = chainPosts[index]?.body as { records: Array<{ ParentId?: string }> };
      expect(body.records[0]?.ParentId).toBe(chain[index - 1]?.Id);
    }
    yield* stack.destroy();
  }),
);

test.provider("refuses a non-scratch org before any write", (stack) =>
  Effect.gen(function* () {
    org.setOrganization({ isSandbox: false, trialExpirationDate: null });
    const production = yield* Effect.exit(stack.deploy(sample(SECRET)));
    expect(Exit.isFailure(production)).toBe(true);
    if (Exit.isFailure(production)) {
      expect(String(production.cause)).toContain("scratch");
      expect(String(production.cause)).toContain("No records were written");
    }
    expect(writes()).toHaveLength(0);
    expect(org.requests.some((request) => request.soql?.includes("FROM Organization"))).toBe(true);
    expect(org.dataRecords("Account")).toHaveLength(0);

    org.requests.length = 0;
    org.setOrganization({ isSandbox: true, trialExpirationDate: null });
    const sandbox = yield* Effect.exit(stack.deploy(sample(SECRET)));
    expect(Exit.isFailure(sandbox)).toBe(true);
    if (Exit.isFailure(sandbox)) {
      expect(String(sandbox.cause)).toContain("TrialExpirationDate");
    }
    expect(writes()).toHaveLength(0);
    expect(org.dataRecords("Account")).toHaveLength(0);
  }),
);

test.provider("does not let a ScratchOrg marker override a non-scratch Organization row", (stack) =>
  Effect.gen(function* () {
    org.setOrganization({ isSandbox: false, trialExpirationDate: null });
    pointAlias("scratch");
    const exit = yield* Effect.exit(
      stack.deploy(
        Effect.gen(function* () {
          return yield* Salesforce.DataSeed("Sample", {
            targetOrg: {
              alias: "scratch",
              orgId: "00D000000000002",
              devHub: "devhub",
              expirationDate: "2026-12-31",
            },
            seed: 1,
            recipe: { Account: { count: 1, fields: { Name: "Should Not Insert" } } },
          });
        }),
      ),
    );
    expect(Exit.isFailure(exit)).toBe(true);
    expect(writes()).toHaveLength(0);
    expect(org.dataRecords("Account")).toHaveLength(0);
  }),
);

test.provider("accepts a ScratchOrg marker when Organization cannot be read", (stack) =>
  Effect.gen(function* () {
    org.setOrganizationQueryFailure(true);
    pointAlias("scratch");
    const created = yield* stack.deploy(
      Effect.gen(function* () {
        return yield* Salesforce.DataSeed("Sample", {
          targetOrg: {
            alias: "scratch",
            orgId: "00D000000000002",
            devHub: "devhub",
            expirationDate: "2026-12-31",
          },
          seed: 1,
          recipe: { Account: { count: 1, fields: { Name: "Marker Account" } } },
        });
      }),
    );
    expect(created.orgId).toBe("00D000000000002");
    expect(org.dataRecords("Account")).toHaveLength(1);
    expect(JSON.stringify(created)).not.toContain("Marker Account");
  }),
);

test.provider("rejects a reference cycle before any write", (stack) =>
  Effect.gen(function* () {
    const exit = yield* Effect.exit(
      stack.deploy(
        Effect.gen(function* () {
          return yield* Salesforce.DataSeed("Sample", {
            seed: 1,
            recipe: {
              Account: {
                count: 2,
                fields: {
                  Name: "Cycle",
                  ParentId: (index) => Salesforce.ref("Account", index === 0 ? 1 : 0),
                },
              },
            },
          });
        }),
      ),
    );
    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) {
      expect(String(exit.cause)).toContain("cycle");
    }
    expect(org.requests).toHaveLength(0);
  }),
);
