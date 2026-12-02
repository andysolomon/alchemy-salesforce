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
});

const writes = (method: string) =>
  org.requests.filter((request) => request.method === method && request.resource === "RedirectWhitelistUrl");

const allow = (url: string, name = "Partner_Site", label?: string) =>
  Effect.gen(function* () {
    return yield* Salesforce.RedirectWhitelistUrl("Partner", {
      name,
      url,
      ...(label === undefined ? {} : { label }),
    });
  });

test.provider("creates, updates in place, and deletes a redirect URL", (stack) =>
  Effect.gen(function* () {
    const created = yield* stack.deploy(allow("https://partner.example.com"));
    expect(created.id).toMatch(/^9V6/);
    expect(created.name).toBe("Partner_Site");
    expect(created.label).toBe("Partner_Site");
    expect(created.url).toBe("https://partner.example.com");
    expect(writes("POST")[0]?.body).toEqual({
      DeveloperName: "Partner_Site",
      MasterLabel: "Partner_Site",
      Url: "https://partner.example.com",
    });

    const updated = yield* stack.deploy(allow("https://*.example.com/start", "Partner_Site", "Partner portal"));
    expect(updated.id).toBe(created.id);
    expect(updated.url).toBe("https://*.example.com/start");
    expect(updated.label).toBe("Partner portal");
    expect(writes("PATCH")).toHaveLength(1);

    yield* stack.destroy();
    expect(org.redirectUrls()).toHaveLength(0);
  }),
);

test.provider("adopts an existing developer name and patches the URL", (stack) =>
  Effect.gen(function* () {
    const existing = org.seedRedirectUrl({
      DeveloperName: "Partner_Site",
      Url: "https://old.example.com",
    });
    const adopted = yield* stack.deploy(allow("example.com"));
    expect(adopted.id).toBe(existing);
    expect(adopted.url).toBe("example.com");
    expect(writes("POST")).toHaveLength(0);
    expect(writes("PATCH")).toHaveLength(1);
    yield* stack.destroy();
  }),
);

test.provider("rejects a bad developer name or a malformed URL before calling Salesforce", (stack) =>
  Effect.gen(function* () {
    const tooLong = `N${"a".repeat(80)}`;
    for (const name of ["1Partner", "Bad__Name", "Bad_", tooLong]) {
      const exit = yield* Effect.exit(stack.deploy(allow("https://partner.example.com", name)));
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        expect(String(exit.cause)).toContain("developer name");
      }
    }
    for (const url of ["malformed^url.example.com", "https://{subdomain}.example.com", "not a url"]) {
      const exit = yield* Effect.exit(stack.deploy(allow(url)));
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        expect(String(exit.cause)).toContain("trusted URL");
      }
    }
    expect(writes("POST")).toHaveLength(0);

    const longName = `N${"a".repeat(40)}`;
    const created = yield* stack.deploy(allow("*.example.com", longName));
    expect(created.name).toBe(longName);
    expect(created.name.length).toBe(41);
    expect(writes("POST")).toHaveLength(1);
    yield* stack.destroy();
  }),
);

test.provider("drift detection reports a URL edited in Setup, and repair puts it back", (stack) =>
  Effect.gen(function* () {
    const deployed = yield* stack.deploy(allow("https://partner.example.com"));
    const target = { name: stack.name, stage: stack.stage };

    const clean = yield* Drift.detect(target).pipe(Effect.provide(stack.state));
    expect(Object.values(clean.resources).map((resource) => resource.action)).toEqual(["unchanged"]);

    org.editRedirectUrl(deployed.id, { Url: "https://evil.example.com" });
    const dirty = yield* Drift.detect(target).pipe(Effect.provide(stack.state));
    const [drifted] = Object.values(dirty.resources);
    expect(drifted?.action).toBe("drifted");
    expect(drifted?.attr?.url).toBe("https://evil.example.com");

    yield* Drift.repair(target).pipe(Effect.provide(stack.state));
    expect(org.redirectUrls().map((row) => row.Url)).toEqual(["https://partner.example.com"]);

    org.setPageSize(1);
    org.seedRedirectUrl({ DeveloperName: "Other_Site", Url: "https://other.example.com" });
    const provider = yield* Salesforce.RedirectWhitelistUrl.Provider;
    expect(provider.nuke?.skip).toBe(true);
    const listed = yield* provider.list();
    expect(listed.map((row) => row.name).sort()).toEqual(["Other_Site", "Partner_Site"]);

    org.reset();
    const missing = yield* Drift.detect(target).pipe(Effect.provide(stack.state));
    expect(Object.values(missing.resources).map((resource) => resource.action)).toEqual(["missing"]);
    yield* stack.destroy();
  }),
);

test.provider("treats a redirect URL deleted out of band as already gone", (stack) =>
  Effect.gen(function* () {
    yield* stack.deploy(allow("https://partner.example.com"));
    org.reset();
    yield* stack.destroy();
    expect(org.redirectUrls()).toHaveLength(0);
  }),
);
