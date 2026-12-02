import * as Test from "@alchemy.run/test/Vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import { afterAll, beforeAll, beforeEach, expect } from "vitest";
import * as Salesforce from "../src/index.js";
import { bindMockOrg } from "./harness.js";
import type { MockOrg } from "./mock-org.js";

const { test } = Test.make({ providers: Salesforce.providers() });
let org: MockOrg;
const orgId = "00D000000000001";
beforeAll(async () => {
  org = await bindMockOrg();
  process.env.SF_ORG_CREDENTIALS = JSON.stringify({
    preview: {
      instanceUrl: org.url,
      accessToken: process.env.SF_ACCESS_TOKEN,
    },
  });
});
afterAll(async () => {
  delete process.env.SF_ORG_CREDENTIALS;
  await org.close();
});
beforeEach(() => {
  org.reset();
  org.seedOrganization.Id = orgId;
});
const fixture = (name = "Sensitive fixture", count = 2, seed = 42) =>
  Salesforce.DataSeed("Seed", {
    targetOrg: "preview",
    orgId,
    seed,
    recipe: {
      contacts: {
        object: "Contact",
        count,
        fields: ({ faker }) => ({
          LastName: faker.person.lastName(),
          AccountId: Salesforce.seedRef("parent"),
        }),
      },
      parent: { object: "Account", fields: { Name: name } },
    },
  });

/** The typed failure's message. A defect would fail the test instead. */
const reason = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.flip(effect).pipe(Effect.map((error) => String((error as { message?: unknown }).message)));

test.provider(
  "creates related records, plans by digest, replaces and deletes tracked children first",
  (stack) =>
    Effect.gen(function* () {
      const first = yield* stack.deploy(fixture());
      expect(first.counts).toEqual({ Account: 1, Contact: 2 });
      const names = first.ids[1].map((id) => org.seedRecords.get(id)?.LastName);
      for (const id of first.ids[1]) expect(org.seedRecords.get(id)?.AccountId).toBe(first.ids[0][0]);
      const plan = yield* stack.plan(fixture());
      expect(Object.values(plan.resources).map((r) => r.action)).toEqual(["noop"]);
      for (const r of Object.values(plan.resources))
        expect(JSON.stringify(["props" in r ? r.props : undefined, r.state])).not.toContain(
          "Sensitive fixture",
        );
      expect(org.requests.filter((r) => r.resource === "graph")).toHaveLength(1);
      org.seedRecords.set("unrelated", {});
      const second = yield* stack.deploy(fixture("New name"));
      expect(second.recipeHash).not.toBe(first.recipeHash);
      expect(second.ids[1].map((id) => org.seedRecords.get(id)?.LastName)).toEqual(names);
      expect(org.requests.filter((r) => r.method === "DELETE").map((r) => r.body)).toEqual([
        first.ids[1],
        first.ids[0],
      ]);
      const third = yield* stack.deploy(fixture("New name", 2, 43));
      expect(third.ids).not.toEqual(second.ids);
      org.seedRecords.delete(third.ids[1][0]);
      yield* stack.destroy();
      expect([...org.seedRecords.keys()]).toEqual(["unrelated"]);
    }),
);

test.provider("chunks large recipes and resolves references across requests", (stack) =>
  Effect.gen(function* () {
    const result = yield* stack.deploy(fixture("Large", 501));
    expect(
      org.requests
        .filter((r) => r.resource === "seed")
        .map((r) => (r.body as { records: unknown[] }).records.length),
    ).toEqual([1, 200, 200, 101]);
    for (const id of result.ids[1]) expect(org.seedRecords.get(id)?.AccountId).toBe(result.ids[0][0]);
    yield* stack.destroy();
    expect(org.seedRecords.size).toBe(0);
  }),
);

test.provider("blocks production, ordinary sandboxes and wrong org IDs before writing", (stack) =>
  Effect.gen(function* () {
    for (const changes of [
      { IsSandbox: false },
      { IsSandbox: true, TrialExpirationDate: null },
      { Id: "00D000000000002", TrialExpirationDate: "2028-01-01" },
    ]) {
      Object.assign(org.seedOrganization, changes);
      expect(Exit.isFailure(yield* Effect.exit(stack.deploy(fixture())))).toBe(true);
    }
    expect(org.requests.filter((r) => r.method !== "GET")).toEqual([]);
  }),
);

test.provider("skips cleanup when the alias has moved", (stack) =>
  Effect.gen(function* () {
    yield* stack.deploy(fixture());
    org.seedOrganization.Id = "00D000000000002";
    yield* stack.destroy();
    expect(org.requests.filter((r) => r.method === "DELETE")).toEqual([]);
  }),
);

test.provider("cleans up completed chunks after a later collection fails", (stack) =>
  Effect.gen(function* () {
    const message = yield* reason(
      stack.deploy(
        Salesforce.DataSeed("FailSeed", {
          targetOrg: "preview",
          orgId,
          recipe: {
            accounts: {
              object: "Account",
              count: 201,
              fields: ({ index }) => ({
                Name: index === 200 ? "Reject this fixture" : "Demo",
              }),
            },
          },
        }),
      ),
    );
    expect(message).toBe(
      "Salesforce rejected the seed (FIELD_CUSTOM_VALIDATION_EXCEPTION): Fixture_Name rule refused [redacted]",
    );
    expect(org.seedRecords.size).toBe(0);
    expect(org.requests.filter((r) => r.method === "DELETE")).toHaveLength(1);
  }),
);

test.provider("reports why Salesforce rejected a graph without the field value", (stack) =>
  Effect.gen(function* () {
    const message = yield* reason(stack.deploy(fixture("Reject this fixture")));
    expect(message).toBe(
      "Salesforce rejected the seed (FIELD_CUSTOM_VALIDATION_EXCEPTION): Fixture_Name rule refused [redacted]",
    );
    expect(org.requests.filter((r) => r.resource === "graph")).toHaveLength(1);
    expect(org.seedRecords.size).toBe(0);
  }),
);

test.provider("writes Date values as UTC calendar dates", (stack) =>
  Effect.gen(function* () {
    const result = yield* stack.deploy(
      Salesforce.DataSeed("Dates", {
        targetOrg: "preview",
        orgId,
        recipe: {
          opportunity: {
            object: "Opportunity",
            fields: ({ faker }) => ({
              Name: "Renewal",
              StageName: "Prospecting",
              CloseDate: new Date("2026-03-05T23:30:00.000Z"),
              Follow_Up__c: faker.date.soon({ days: 30 }),
            }),
          },
        },
      }),
    );
    const stored = org.seedRecords.get(result.ids[0][0]);
    expect(stored?.CloseDate).toBe("2026-03-05");
    expect(stored?.Follow_Up__c).toMatch(/^2024-0[12]-\d{2}$/);
  }),
);

test.provider("keeps a named reference when the named records are reordered", (stack) =>
  Effect.gen(function* () {
    const named = (order: ReadonlyArray<"pilot" | "renewal">) =>
      Salesforce.DataSeed("Named", {
        targetOrg: "preview",
        orgId,
        recipe: {
          accounts: {
            object: "Account",
            records: order.map((name) => ({ name, fields: { Name: `${name} account` } })),
          },
          buyer: {
            object: "Contact",
            fields: { LastName: "Buyer", AccountId: Salesforce.seedRef("accounts", "renewal") },
          },
        },
      });
    for (const order of [["pilot", "renewal"], ["renewal", "pilot"]] as const) {
      const result = yield* stack.deploy(named(order));
      const buyer = org.seedRecords.get(result.ids[1][0]);
      expect(org.seedRecords.get(String(buyer?.AccountId))?.Name).toBe("renewal account");
    }
  }),
);

test.provider("checks a changed target before removing existing fixtures", (stack) =>
  Effect.gen(function* () {
    yield* stack.deploy(fixture());
    org.seedOrganization.IsSandbox = false;
    const writes = org.requests.filter((r) => r.method !== "GET").length;
    const failed = yield* Effect.exit(stack.deploy(fixture("Changed name")));
    expect(Exit.isFailure(failed)).toBe(true);
    expect(org.requests.filter((r) => r.method !== "GET")).toHaveLength(writes);
  }),
);

test.provider("names the recipe problem as a failure before any request", (stack) =>
  Effect.gen(function* () {
    const bad = (recipe: Salesforce.SeedRecipe) =>
      reason(stack.deploy(Salesforce.DataSeed("Bad", { targetOrg: "preview", orgId, recipe })));
    expect(yield* bad({ self: { object: "Account", fields: { ParentId: Salesforce.seedRef("self") } } })).toBe(
      'Invalid DataSeed recipe. The recipe has a reference cycle involving "self".',
    );
    expect(
      yield* bad({ people: { object: "Contact", fields: { AccountId: Salesforce.seedRef("missing") } } }),
    ).toBe(
      'Invalid DataSeed recipe. Group "people" record 0 field AccountId references group "missing", which is not in the recipe.',
    );
    expect(
      yield* bad({
        accounts: { object: "Account", records: [{ name: "pilot", fields: { Name: "Pilot" } }] },
        people: { object: "Contact", fields: { AccountId: Salesforce.seedRef("accounts", "renewal") } },
      }),
    ).toBe(
      'Invalid DataSeed recipe. Group "people" record 0 field AccountId references "renewal", but group "accounts" has no record named "renewal".',
    );
    expect(yield* bad({ people: { object: "Bad Name!", fields: {} } })).toContain("sObject API name");
    expect(
      yield* bad({ people: { object: "Contact", count: 2, fields: () => ({ LastName: undefined as never }) } }),
    ).toBe(
      'Invalid DataSeed recipe. Group "people" record 0 field LastName is undefined. Use a string, number, boolean, null, Date or seedRef().',
    );
    expect(org.requests).toEqual([]);
  }),
);
