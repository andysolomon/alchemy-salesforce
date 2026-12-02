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
  org.requests.filter((request) => request.method === method && request.resource === "IframeWhiteListUrl");

const allow = (url: string, context: Salesforce.IframeContext = "Surveys") =>
  Effect.gen(function* () {
    return yield* Salesforce.IframeWhiteListUrl("Surveys", { url, context });
  });

test.provider("creates, updates in place, and deletes a trusted iframe domain", (stack) =>
  Effect.gen(function* () {
    const created = yield* stack.deploy(allow("https://surveys.example.com/"));
    expect(created.id).toMatch(/^6TS/);
    expect(created.url).toBe("https://surveys.example.com");
    expect(created.context).toBe("Surveys");
    expect(writes("POST")).toHaveLength(1);
    expect(writes("POST")[0]?.body).toEqual({
      Url: "https://surveys.example.com",
      Context: "Surveys",
    });

    const updated = yield* stack.deploy(allow("https://*.example.com", "LightningOut"));
    expect(updated.id).toBe(created.id);
    expect(updated.url).toBe("https://*.example.com");
    expect(updated.context).toBe("LightningOut");
    expect(writes("PATCH")).toHaveLength(1);
    expect(writes("PATCH")[0]?.body).toEqual({
      Url: "https://*.example.com",
      Context: "LightningOut",
    });

    yield* stack.destroy();
    expect(org.iframeUrls()).toHaveLength(0);
  }),
);

test.provider("adopts an existing domain and patches its context", (stack) =>
  Effect.gen(function* () {
    const existing = org.seedIframeUrl({
      Url: "https://surveys.example.com",
      Context: "VisualforcePages",
    });
    const adopted = yield* stack.deploy(allow("https://surveys.example.com", "Surveys"));
    expect(adopted.id).toBe(existing);
    expect(adopted.context).toBe("Surveys");
    expect(writes("POST")).toHaveLength(0);
    expect(writes("PATCH")).toHaveLength(1);
    yield* stack.destroy();
  }),
);

test.provider("rejects a path, plain HTTP, or an unknown context before calling Salesforce", (stack) =>
  Effect.gen(function* () {
    for (const bad of ["https://app.example.com/api", "http://app.example.com", "app.example.com/path"]) {
      const exit = yield* Effect.exit(stack.deploy(allow(bad)));
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        expect(String(exit.cause)).toContain("must be a domain");
      }
    }
    const badContext = yield* Effect.exit(
      stack.deploy(
        Effect.gen(function* () {
          return yield* Salesforce.IframeWhiteListUrl("Surveys", {
            url: "https://surveys.example.com",
            context: "All" as Salesforce.IframeContext,
          });
        }),
      ),
    );
    expect(Exit.isFailure(badContext)).toBe(true);
    if (Exit.isFailure(badContext)) {
      expect(String(badContext.cause)).toContain("context");
    }
    expect(writes("POST")).toHaveLength(0);

    const bare = yield* stack.deploy(allow("*example.com", "UIEmbedding"));
    expect(bare.url).toBe("*example.com");
    expect(bare.context).toBe("UIEmbedding");
    expect(writes("POST")).toHaveLength(1);
    yield* stack.destroy();
  }),
);

test.provider("drift detection reports a domain edited in Setup, and repair puts it back", (stack) =>
  Effect.gen(function* () {
    const deployed = yield* stack.deploy(allow("example.com", "DCH_ADDIN_APP"));
    const target = { name: stack.name, stage: stack.stage };

    const clean = yield* Drift.detect(target).pipe(Effect.provide(stack.state));
    expect(Object.values(clean.resources).map((resource) => resource.action)).toEqual(["unchanged"]);

    org.editIframeUrl(deployed.id, { Url: "https://evil.example.com", Context: "Surveys" });
    const dirty = yield* Drift.detect(target).pipe(Effect.provide(stack.state));
    const [drifted] = Object.values(dirty.resources);
    expect(drifted?.action).toBe("drifted");
    expect(drifted?.attr?.url).toBe("https://evil.example.com");
    expect(drifted?.attr?.context).toBe("Surveys");

    yield* Drift.repair(target).pipe(Effect.provide(stack.state));
    expect(org.iframeUrls()).toEqual([
      { Id: deployed.id, Url: "example.com", Context: "DCH_ADDIN_APP" },
    ]);

    org.setPageSize(1);
    org.seedIframeUrl({ Url: "https://other.example.com", Context: "Surveys" });
    const provider = yield* Salesforce.IframeWhiteListUrl.Provider;
    expect(provider.nuke?.skip).toBe(true);
    const listed = yield* provider.list();
    expect(listed.map((row) => row.url).sort()).toEqual(["example.com", "https://other.example.com"]);

    org.reset();
    const missing = yield* Drift.detect(target).pipe(Effect.provide(stack.state));
    expect(Object.values(missing.resources).map((resource) => resource.action)).toEqual(["missing"]);
    yield* stack.destroy();
  }),
);

test.provider("treats a domain deleted out of band as already gone", (stack) =>
  Effect.gen(function* () {
    yield* stack.deploy(allow("https://surveys.example.com"));
    org.reset();
    yield* stack.destroy();
    expect(org.iframeUrls()).toHaveLength(0);
  }),
);
