import * as Test from "@alchemy.run/test/Vitest";
import { Drift } from "alchemy";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Redacted from "effect/Redacted";
import * as Salesforce from "../src/salesforce/index.js";
import { clearAuthProviderSecrets } from "../src/salesforce/authProviderSecrets.js";
import { sha256Hex } from "../src/salesforce/hash.js";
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
  clearAuthProviderSecrets();
});

const KEY = "auth-provider-consumer-key";
const SECRET = "auth-provider-secret-value";
const ROTATED = "auth-provider-secret-rotated";
const PLACEHOLDER = Salesforce.CONSUMER_SECRET_PLACEHOLDER;

const writes = () => org.requests.filter((request) => request.resource === "AuthProvider" && request.method !== "GET");

const persistedText = (planned: { readonly resources: Record<string, { state?: unknown; props?: unknown }> }): string =>
  Object.values(planned.resources)
    .map((resource) => JSON.stringify({ props: resource.props, state: resource.state }))
    .join("\n");

const openId = (overrides?: { readonly friendlyName?: string; readonly consumerSecret?: string; readonly consumerKey?: string }) =>
  Effect.gen(function* () {
    return yield* Salesforce.AuthProvider("GoogleLogin", {
      developerName: "GoogleLogin",
      friendlyName: overrides?.friendlyName ?? "Google Login",
      providerType: "OpenIdConnect",
      consumerKey: Redacted.make(overrides?.consumerKey ?? KEY),
      consumerSecret: Redacted.make(overrides?.consumerSecret ?? SECRET),
      authorizeUrl: "https://idp.example.com/authorize",
      tokenUrl: "https://idp.example.com/token",
      userInfoUrl: "https://idp.example.com/userinfo",
      defaultScopes: "openid email",
      executionUser: "admin@example.com",
      registrationHandler: "GoogleRegistration",
      pkceEnabled: true,
      sendClientCredentialsInHeader: true,
    });
  });

describe("consumer secret placeholder", () => {
  it("recognizes the metadata placeholder and an asterisk mask", () => {
    expect(Salesforce.isConsumerSecretPlaceholder(PLACEHOLDER)).toBe(true);
    expect(Salesforce.isConsumerSecretPlaceholder("********")).toBe(true);
    expect(Salesforce.isConsumerSecretPlaceholder(SECRET)).toBe(false);
    expect(PLACEHOLDER).toBe("Placeholder_Value");
  });
});

test.provider("creates, plans a noop, updates without the secret, and deletes", (stack) =>
  Effect.gen(function* () {
    const userId = org.seedUser("admin@example.com");
    const classId = org.seedApexClass("GoogleRegistration");
    const preview = yield* stack.plan(openId());
    expect(persistedText(preview)).not.toContain(SECRET);
    expect(persistedText(preview)).not.toContain(KEY);
    expect(persistedText(preview)).not.toContain(PLACEHOLDER);

    const created = yield* stack.deploy(openId());
    expect(created.id.startsWith("0SO")).toBe(true);
    expect(created.developerName).toBe("GoogleLogin");
    expect(created.friendlyName).toBe("Google Login");
    expect(created.executionUserId).toBe(userId);
    expect(created.registrationHandlerId).toBe(classId);
    expect(created.consumerKeySha256).toBe(sha256Hex(KEY));
    expect(created.consumerSecretSha256).toBe(sha256Hex(SECRET));
    expect(created.ssoKickoffUrl).toBe("https://mock.example/auth/sso/GoogleLogin");
    expect(JSON.stringify(created)).not.toContain(SECRET);
    expect(JSON.stringify(created)).not.toContain(KEY);
    expect(JSON.stringify(created)).not.toContain(PLACEHOLDER);
    expect(writes().map((request) => request.method)).toEqual(["POST"]);
    expect(writes()[0]?.body).toEqual({
      DeveloperName: "GoogleLogin",
      FriendlyName: "Google Login",
      ProviderType: "OpenIdConnect",
      OptionsIncludeOrgIdInId: false,
      OptionsIsPkceEnabled: true,
      OptionsSendAccessTokenInHeader: false,
      OptionsSendClientCredentialsInHeader: true,
      OptionsSendSecretInApis: true,
      AuthorizeUrl: "https://idp.example.com/authorize",
      TokenUrl: "https://idp.example.com/token",
      UserInfoUrl: "https://idp.example.com/userinfo",
      DefaultScopes: "openid email",
      ExecutionUserId: userId,
      RegistrationHandlerId: classId,
      ConsumerKey: KEY,
      ConsumerSecret: SECRET,
    });
    expect(org.authProviders()[0]?.consumerSecret).toBe(SECRET);

    const planned = yield* stack.plan(openId());
    expect(Object.values(planned.resources).every((resource) => resource.action === "noop")).toBe(true);
    expect(persistedText(planned)).not.toContain(SECRET);
    expect(persistedText(planned)).not.toContain(KEY);
    expect(persistedText(planned)).toContain("consumerSecretSha256");
    expect(writes()).toHaveLength(1);

    const updated = yield* stack.deploy(openId({ friendlyName: "Google Login 2" }));
    expect(updated.id).toBe(created.id);
    expect(updated.friendlyName).toBe("Google Login 2");
    expect(updated.consumerSecretSha256).toBe(created.consumerSecretSha256);
    const patch = writes().filter((request) => request.method === "PATCH");
    expect(patch).toHaveLength(1);
    expect(patch[0]?.body).toEqual({ FriendlyName: "Google Login 2" });
    expect(JSON.stringify(patch[0]?.body)).not.toContain(SECRET);
    expect(JSON.stringify(patch[0]?.body)).not.toContain(KEY);
    expect(JSON.stringify(patch[0]?.body)).not.toContain(PLACEHOLDER);
    expect(org.authProviders()[0]?.consumerSecret).toBe(SECRET);

    yield* stack.destroy();
    expect(org.authProviders()).toHaveLength(0);
  }),
);

test.provider("adopts an existing provider and does not write the placeholder or the secret", (stack) =>
  Effect.gen(function* () {
    const userId = org.seedUser("admin@example.com");
    const classId = org.seedApexClass("GoogleRegistration");
    const existing = org.seedAuthProvider({
      developerName: "GoogleLogin",
      friendlyName: "Old Name",
      providerType: "OpenIdConnect",
      consumerKey: KEY,
      consumerSecret: SECRET,
      authorizeUrl: "https://idp.example.com/authorize",
      tokenUrl: "https://idp.example.com/token",
      userInfoUrl: "https://idp.example.com/userinfo",
      defaultScopes: "openid email",
      executionUserId: userId,
      registrationHandlerId: classId,
      pkceEnabled: true,
      sendClientCredentialsInHeader: true,
    });
    const adopted = yield* stack.deploy(openId({ friendlyName: "Google Login" }));
    expect(adopted.id).toBe(existing);
    expect(writes().map((request) => request.method)).toEqual(["PATCH"]);
    expect(writes()[0]?.body).toEqual({ FriendlyName: "Google Login" });
    expect(JSON.stringify(writes()[0]?.body)).not.toContain(PLACEHOLDER);
    expect(JSON.stringify(writes()[0]?.body)).not.toContain(SECRET);
    expect(org.authProviders()[0]?.consumerSecret).toBe(SECRET);
    expect(adopted.consumerSecretSha256).toBe(sha256Hex(SECRET));
    expect(JSON.stringify(adopted)).not.toContain(SECRET);
    expect(JSON.stringify(adopted)).not.toContain(PLACEHOLDER);

    const planned = yield* stack.plan(openId());
    expect(persistedText(planned)).not.toContain(SECRET);
    expect(persistedText(planned)).not.toContain(KEY);
    expect(persistedText(planned)).not.toContain(PLACEHOLDER);
    yield* stack.destroy();
  }),
);

test.provider("refuses to change a consumer secret and does not send the new value", (stack) =>
  Effect.gen(function* () {
    org.seedUser("admin@example.com");
    org.seedApexClass("GoogleRegistration");
    yield* stack.deploy(openId());
    const exit = yield* Effect.exit(stack.deploy(openId({ consumerSecret: ROTATED })));
    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) {
      const text = String(exit.cause);
      expect(text).toContain("ConsumerSecret cannot be changed");
      expect(text).not.toContain(SECRET);
      expect(text).not.toContain(ROTATED);
      expect(text).not.toContain(KEY);
    }
    expect(writes().map((request) => request.method)).toEqual(["POST"]);
    expect(org.authProviders()[0]?.consumerSecret).toBe(SECRET);
    expect(JSON.stringify(writes())).not.toContain(ROTATED);
  }),
);

test.provider("rejects the metadata placeholder before calling Salesforce", (stack) =>
  Effect.gen(function* () {
    const exit = yield* Effect.exit(stack.deploy(openId({ consumerSecret: PLACEHOLDER })));
    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) {
      const text = String(exit.cause);
      expect(text).toContain("placeholder");
      expect(text).not.toContain(KEY);
    }
    expect(org.requests.filter((request) => request.resource === "AuthProvider" || request.soql?.includes("AuthProvider"))).toHaveLength(0);
    expect(org.authProviders()).toHaveLength(0);
  }),
);

test.provider("does not round-trip a retrieved secret or an asterisk mask", (stack) =>
  Effect.gen(function* () {
    org.seedUser("admin@example.com");
    org.seedApexClass("GoogleRegistration");
    org.setAuthProviderSecretReadback("plaintext");
    const created = yield* stack.deploy(openId());
    expect(created.consumerSecretSha256).toBe(sha256Hex(SECRET));
    expect(JSON.stringify(created)).not.toContain(SECRET);
    const planned = yield* stack.plan(openId());
    expect(Object.values(planned.resources).every((resource) => resource.action === "noop")).toBe(true);
    expect(persistedText(planned)).not.toContain(SECRET);
    expect(persistedText(planned)).not.toContain(KEY);
    const patch = writes().filter((request) => request.method === "PATCH");
    expect(patch).toHaveLength(0);
    expect(org.authProviders()[0]?.consumerSecret).toBe(SECRET);
    yield* stack.destroy();
  }),
);

test.provider("fails when retrieve returns a different plaintext secret", (stack) =>
  Effect.gen(function* () {
    const userId = org.seedUser("admin@example.com");
    const classId = org.seedApexClass("GoogleRegistration");
    org.seedAuthProvider({
      developerName: "GoogleLogin",
      friendlyName: "Google Login",
      providerType: "OpenIdConnect",
      consumerKey: KEY,
      consumerSecret: SECRET,
      authorizeUrl: "https://idp.example.com/authorize",
      tokenUrl: "https://idp.example.com/token",
      userInfoUrl: "https://idp.example.com/userinfo",
      defaultScopes: "openid email",
      executionUserId: userId,
      registrationHandlerId: classId,
      pkceEnabled: true,
      sendClientCredentialsInHeader: true,
    });
    org.setAuthProviderSecretReadback("plaintext");
    const exit = yield* Effect.exit(stack.deploy(openId({ consumerSecret: ROTATED })));
    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) {
      const text = String(exit.cause);
      expect(text).toContain("does not match");
      expect(text).not.toContain(SECRET);
      expect(text).not.toContain(ROTATED);
    }
    expect(writes()).toHaveLength(0);
    expect(org.authProviders()[0]?.consumerSecret).toBe(SECRET);
  }),
);

test.provider("does not send an asterisk mask back on update", (stack) =>
  Effect.gen(function* () {
    const userId = org.seedUser("admin@example.com");
    const classId = org.seedApexClass("GoogleRegistration");
    org.seedAuthProvider({
      developerName: "GoogleLogin",
      friendlyName: "Old Name",
      providerType: "OpenIdConnect",
      consumerKey: KEY,
      consumerSecret: SECRET,
      authorizeUrl: "https://idp.example.com/authorize",
      tokenUrl: "https://idp.example.com/token",
      userInfoUrl: "https://idp.example.com/userinfo",
      defaultScopes: "openid email",
      executionUserId: userId,
      registrationHandlerId: classId,
      pkceEnabled: true,
      sendClientCredentialsInHeader: true,
    });
    org.setAuthProviderSecretReadback("mask");
    const adopted = yield* stack.deploy(openId());
    expect(adopted.consumerSecretSha256).toBe(sha256Hex(SECRET));
    expect(writes()[0]?.body).toEqual({ FriendlyName: "Google Login" });
    expect(JSON.stringify(writes()[0]?.body)).not.toContain("********");
    expect(JSON.stringify(adopted)).not.toContain(SECRET);
    expect(JSON.stringify(adopted)).not.toContain("********");
    expect(org.authProviders()[0]?.consumerSecret).toBe(SECRET);
    yield* stack.destroy();
  }),
);

test.provider("redacts a consumer secret echoed by Salesforce", (stack) =>
  Effect.gen(function* () {
    org.seedUser("admin@example.com");
    org.seedApexClass("GoogleRegistration");
    org.setEchoAuthProviderSecret(true);
    const exit = yield* Effect.exit(stack.deploy(openId()));
    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) {
      const text = String(exit.cause);
      expect(text).not.toContain(SECRET);
      expect(text).not.toContain(KEY);
      expect(text).toContain("[redacted]");
    }
    expect(org.authProviders()).toHaveLength(0);
  }),
);

test.provider("creates a Salesforce-managed provider with no consumer secret", (stack) =>
  Effect.gen(function* () {
    const created = yield* stack.deploy(
      Effect.gen(function* () {
        return yield* Salesforce.AuthProvider("FacebookLogin", {
          developerName: "FacebookLogin",
          friendlyName: "Facebook",
          providerType: "Facebook",
        });
      }),
    );
    expect(created.consumerKeySha256).toBeNull();
    expect(created.consumerSecretSha256).toBeNull();
    expect(writes()[0]?.body).toEqual({
      DeveloperName: "FacebookLogin",
      FriendlyName: "Facebook",
      ProviderType: "Facebook",
      OptionsIncludeOrgIdInId: false,
      OptionsIsPkceEnabled: false,
      OptionsSendAccessTokenInHeader: false,
      OptionsSendClientCredentialsInHeader: false,
      OptionsSendSecretInApis: true,
    });
    expect(org.authProviders()[0]?.consumerSecret).toBeNull();
    const planned = yield* stack.plan(
      Effect.gen(function* () {
        return yield* Salesforce.AuthProvider("FacebookLogin", {
          developerName: "FacebookLogin",
          friendlyName: "Facebook",
          providerType: "Facebook",
        });
      }),
    );
    expect(Object.values(planned.resources).every((resource) => resource.action === "noop")).toBe(true);
    yield* stack.destroy();
  }),
);

test.provider("rejects OpenID Connect without endpoints before create", (stack) =>
  Effect.gen(function* () {
    const exit = yield* Effect.exit(
      stack.deploy(
        Effect.gen(function* () {
          return yield* Salesforce.AuthProvider("GoogleLogin", {
            developerName: "GoogleLogin",
            friendlyName: "Google",
            providerType: "OpenIdConnect",
            consumerKey: KEY,
            consumerSecret: SECRET,
          });
        }),
      ),
    );
    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) {
      expect(String(exit.cause)).toContain("authorizeUrl, tokenUrl, and userInfoUrl");
      expect(String(exit.cause)).not.toContain(SECRET);
    }
    expect(writes()).toHaveLength(0);
  }),
);

test.provider("does not disable OptionsIncludeOrgIdInId", (stack) =>
  Effect.gen(function* () {
    const created = yield* stack.deploy(
      Effect.gen(function* () {
        return yield* Salesforce.AuthProvider("SalesforceLogin", {
          developerName: "SalesforceLogin",
          friendlyName: "Salesforce",
          providerType: "Salesforce",
          includeOrgIdInIdentifier: true,
        });
      }),
    );
    expect(created.includeOrgIdInIdentifier).toBe(true);
    const exit = yield* Effect.exit(
      stack.deploy(
        Effect.gen(function* () {
          return yield* Salesforce.AuthProvider("SalesforceLogin", {
            developerName: "SalesforceLogin",
            friendlyName: "Salesforce",
            providerType: "Salesforce",
            includeOrgIdInIdentifier: false,
          });
        }),
      ),
    );
    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) {
      expect(String(exit.cause)).toContain("cannot be disabled");
    }
    expect(org.authProviders()[0]?.includeOrgId).toBe(true);
    expect(writes().map((request) => request.method)).toEqual(["POST"]);
  }),
);

test.provider("stores only the Apple EcKey digest", (stack) =>
  Effect.gen(function* () {
    const ecKey = "eckey-0123456789abcdef0123";
    const created = yield* stack.deploy(
      Effect.gen(function* () {
        return yield* Salesforce.AuthProvider("AppleLogin", {
          developerName: "AppleLogin",
          friendlyName: "Apple",
          providerType: "Apple",
          appleTeam: "ABCDE12345",
          ecKey: Redacted.make(ecKey),
        });
      }),
    );
    expect(created.ecKeySha256).toBe(sha256Hex(ecKey));
    expect(created.appleTeam).toBe("ABCDE12345");
    expect(JSON.stringify(created)).not.toContain(ecKey);
    expect(writes()[0]?.body).toMatchObject({
      ProviderType: "Apple",
      AppleTeam: "ABCDE12345",
      EcKey: ecKey,
    });
    const planned = yield* stack.plan(
      Effect.gen(function* () {
        return yield* Salesforce.AuthProvider("AppleLogin", {
          developerName: "AppleLogin",
          friendlyName: "Apple",
          providerType: "Apple",
          appleTeam: "ABCDE12345",
          ecKey: Redacted.make(ecKey),
        });
      }),
    );
    expect(persistedText(planned)).not.toContain(ecKey);
    expect(Object.values(planned.resources).every((resource) => resource.action === "noop")).toBe(true);
    yield* stack.destroy();
  }),
);

test.provider("rotates the consumer key without sending the secret", (stack) =>
  Effect.gen(function* () {
    org.seedUser("admin@example.com");
    org.seedApexClass("GoogleRegistration");
    const created = yield* stack.deploy(openId());
    const nextKey = "auth-provider-consumer-key-2";
    const updated = yield* stack.deploy(openId({ consumerKey: nextKey }));
    expect(updated.id).toBe(created.id);
    expect(updated.consumerKeySha256).toBe(sha256Hex(nextKey));
    expect(updated.consumerSecretSha256).toBe(sha256Hex(SECRET));
    const patch = writes().filter((request) => request.method === "PATCH")[0];
    expect(patch?.body).toEqual({ ConsumerKey: nextKey });
    expect(JSON.stringify(updated)).not.toContain(nextKey);
    expect(JSON.stringify(updated)).not.toContain(SECRET);
    expect(org.authProviders()[0]?.consumerSecret).toBe(SECRET);
    expect(org.authProviders()[0]?.consumerKey).toBe(nextKey);
    yield* stack.destroy();
  }),
);

test.provider("drift repairs a friendly name without sending the secret", (stack) =>
  Effect.gen(function* () {
    org.seedUser("admin@example.com");
    org.seedApexClass("GoogleRegistration");
    const deployed = yield* stack.deploy(openId());
    const target = { name: stack.name, stage: stack.stage };
    const clean = yield* Drift.detect(target).pipe(Effect.provide(stack.state));
    expect(Object.values(clean.resources).map((resource) => resource.action)).toEqual(["unchanged"]);

    org.editAuthProvider(deployed.id, { friendlyName: "Changed In Setup" });
    const dirty = yield* Drift.detect(target).pipe(Effect.provide(stack.state));
    const [drifted] = Object.values(dirty.resources);
    expect(drifted?.action).toBe("drifted");
    expect(drifted?.attr?.friendlyName).toBe("Changed In Setup");
    expect(JSON.stringify(drifted?.attr)).not.toContain(SECRET);
    expect(JSON.stringify(drifted?.attr)).not.toContain(KEY);

    yield* Drift.repair(target).pipe(Effect.provide(stack.state));
    expect(org.authProviders()[0]?.friendlyName).toBe("Google Login");
    expect(org.authProviders()[0]?.consumerSecret).toBe(SECRET);
    const patch = writes().filter((request) => request.method === "PATCH").at(-1);
    expect(patch?.body).toEqual({ FriendlyName: "Google Login" });
    yield* stack.destroy();
  }),
);

test.provider("treats a provider deleted out of band as already gone", (stack) =>
  Effect.gen(function* () {
    org.seedUser("admin@example.com");
    org.seedApexClass("GoogleRegistration");
    yield* stack.deploy(openId());
    org.reset();
    clearAuthProviderSecrets();
    yield* stack.destroy();
    expect(org.authProviders()).toHaveLength(0);
  }),
);

test.provider("lists providers without the consumer key or secret", (stack) =>
  Effect.gen(function* () {
    org.seedAuthProvider({
      developerName: "GoogleLogin",
      friendlyName: "Google",
      providerType: "OpenIdConnect",
      consumerKey: KEY,
      consumerSecret: SECRET,
    });
    const provider = yield* Salesforce.AuthProvider.Provider;
    expect(provider.nuke?.skip).toBe(true);
    const listed = yield* provider.list();
    expect(listed.map((row) => row.developerName)).toEqual(["GoogleLogin"]);
    expect(listed[0]?.consumerKeySha256).toBe(sha256Hex(KEY));
    expect(listed[0]?.consumerSecretSha256).toBeNull();
    expect(JSON.stringify(listed)).not.toContain(KEY);
    expect(JSON.stringify(listed)).not.toContain(SECRET);
    expect(JSON.stringify(listed)).not.toContain(PLACEHOLDER);
    yield* stack.destroy();
  }),
);
