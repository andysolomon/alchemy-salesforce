import * as Test from "@alchemy.run/test/Vitest";
import { Drift } from "alchemy";
import { afterAll, beforeAll, beforeEach, expect } from "vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Salesforce from "../src/salesforce/index.js";
import { bindMockOrg } from "./harness.js";
import type { MockOrg } from "./mock-org.js";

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
  org.seedUser("ada@example.com");
  org.seedUser("grace@example.com");
  org.seedUser("o'hara@example.com");
  org.seedPermissionSetLicense("SalesUserPsl");
  org.seedPermissionSetLicense("ServiceUserPsl");
});

const posts = () =>
  org.requests.filter((request) => request.method === "POST" && request.resource === "PermissionSetLicenseAssign");

const assign = (permissionSetLicense: string, username = "ada@example.com") =>
  Effect.gen(function* () {
    return yield* Salesforce.PermissionSetLicenseAssign("SalesUser", { permissionSetLicense, username });
  });

test.provider("assigns an existing license and does not create a second row", (stack) =>
  Effect.gen(function* () {
    const created = yield* stack.deploy(assign("SalesUserPsl"));
    expect(created.id).toMatch(/^2LA/);
    expect(created.username).toBe("ada@example.com");
    expect(created.permissionSetLicense).toBe("SalesUserPsl");
    expect(created.permissionSetLicenseId).toMatch(/^0PL/);
    expect(posts()).toHaveLength(1);
    expect(posts()[0]?.body).toEqual({
      AssigneeId: created.assigneeId,
      PermissionSetLicenseId: created.permissionSetLicenseId,
    });

    const again = yield* stack.deploy(assign("SalesUserPsl"));
    expect(again.id).toBe(created.id);
    expect(posts()).toHaveLength(1);
    expect(org.licenseAssignments()).toHaveLength(1);

    yield* stack.destroy();
    expect(org.licenseAssignments()).toHaveLength(0);
  }),
);

test.provider("adopts an existing license assignment instead of inserting a duplicate", (stack) =>
  Effect.gen(function* () {
    org.reset();
    const userId = org.seedUser("ada@example.com");
    const licenseId = org.seedPermissionSetLicense("SalesUserPsl");
    const existing = org.seedLicenseAssignment(userId, licenseId);
    const adopted = yield* stack.deploy(assign("SalesUserPsl"));
    expect(adopted.id).toBe(existing);
    expect(posts()).toHaveLength(0);
    yield* stack.destroy();
    expect(org.licenseAssignments()).toHaveLength(0);
  }),
);

test.provider("replaces the assignment when the user or the license changes", (stack) =>
  Effect.gen(function* () {
    const created = yield* stack.deploy(assign("SalesUserPsl"));
    const planned = yield* stack.plan(assign("SalesUserPsl", "grace@example.com"));
    const replacement = Object.values(planned.resources).find((resource) => resource.action === "replace");
    expect(replacement?.action).toBe("replace");
    if (replacement?.action === "replace") {
      expect(replacement.deleteFirst).toBe(true);
    }

    const updated = yield* stack.deploy(assign("SalesUserPsl", "grace@example.com"));
    expect(updated.id).not.toBe(created.id);
    expect(updated.username).toBe("grace@example.com");
    expect(org.licenseAssignments()).toHaveLength(1);

    const relicensed = yield* stack.deploy(assign("ServiceUserPsl", "grace@example.com"));
    expect(relicensed.id).not.toBe(updated.id);
    expect(relicensed.permissionSetLicense).toBe("ServiceUserPsl");
    expect(org.licenseAssignments()).toHaveLength(1);
    yield* stack.destroy();
  }),
);

test.provider("does not assign a missing user, a missing license, or a disabled license", (stack) =>
  Effect.gen(function* () {
    const missingUser = yield* Effect.exit(stack.deploy(assign("SalesUserPsl", "missing@example.com")));
    expect(Exit.isFailure(missingUser)).toBe(true);
    if (Exit.isFailure(missingUser)) {
      expect(String(missingUser.cause)).toContain("missing@example.com");
      expect(String(missingUser.cause)).toContain("existing user");
    }

    const missingLicense = yield* Effect.exit(stack.deploy(assign("DoesNotExist")));
    expect(Exit.isFailure(missingLicense)).toBe(true);
    if (Exit.isFailure(missingLicense)) {
      expect(String(missingLicense.cause)).toContain("DoesNotExist");
      expect(String(missingLicense.cause)).toContain("does not create");
    }

    org.seedPermissionSetLicense("DisabledPsl", { status: "Disabled" });
    const disabled = yield* Effect.exit(stack.deploy(assign("DisabledPsl")));
    expect(Exit.isFailure(disabled)).toBe(true);
    if (Exit.isFailure(disabled)) {
      expect(String(disabled.cause)).toContain("Disabled");
    }

    org.seedPermissionSetLicense("SalesUserPsl");
    const ambiguous = yield* Effect.exit(stack.deploy(assign("SalesUserPsl")));
    expect(Exit.isFailure(ambiguous)).toBe(true);
    if (Exit.isFailure(ambiguous)) {
      expect(String(ambiguous.cause)).toContain("More than one");
    }
    expect(posts()).toHaveLength(0);
  }),
);

test.provider("escapes quotes in usernames and lists every assignment", (stack) =>
  Effect.gen(function* () {
    const created = yield* stack.deploy(assign("SalesUserPsl", "o'hara@example.com"));
    expect(created.username).toBe("o'hara@example.com");
    const userQuery = org.requests.find((request) => request.soql?.includes("FROM User"));
    expect(userQuery?.soql).toContain("o\\'hara@example.com");

    org.setPageSize(1);
    const provider = yield* Salesforce.PermissionSetLicenseAssign.Provider;
    expect(provider.nuke?.skip).toBe(true);
    const listed = yield* provider.list();
    expect(listed.map((row) => row.username)).toEqual(["o'hara@example.com"]);
    yield* stack.destroy();
  }),
);

test.provider("drift detection reports an assignment removed in Setup", (stack) =>
  Effect.gen(function* () {
    const created = yield* stack.deploy(assign("SalesUserPsl"));
    const target = { name: stack.name, stage: stack.stage };

    const clean = yield* Drift.detect(target).pipe(Effect.provide(stack.state));
    expect(Object.values(clean.resources).map((resource) => resource.action)).toEqual(["unchanged"]);

    org.deleteLicenseAssignment(created.id);
    const missing = yield* Drift.detect(target).pipe(Effect.provide(stack.state));
    expect(Object.values(missing.resources).map((resource) => resource.action)).toEqual(["missing"]);

    yield* Drift.repair(target).pipe(Effect.provide(stack.state));
    expect(org.licenseAssignments()).toHaveLength(1);
    yield* stack.destroy();
  }),
);
