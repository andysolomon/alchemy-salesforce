import { CONSUMER_SECRET_PLACEHOLDER } from "../../../src/salesforce/authProviderSecrets.js";
import type { OrgContext } from "../context.js";
import type { SfRecord } from "../store.js";
import { created, existing, failure, noContent, ok, type SObjectHandler } from "./handler.js";

/**
 * API 68 `AuthProvider` columns this provider reads or writes.
 * Kickoff URLs are read-only and are not accepted on create or update.
 */
const FIELDS = [
  "DeveloperName",
  "FriendlyName",
  "ProviderType",
  "ConsumerKey",
  "ConsumerSecret",
  "EcKey",
  "AuthorizeUrl",
  "TokenUrl",
  "UserInfoUrl",
  "DefaultScopes",
  "ErrorUrl",
  "IconUrl",
  "IdTokenIssuer",
  "LogoutUrl",
  "AppleTeam",
  "CustomMetadataTypeRecord",
  "ExecutionUserId",
  "RegistrationHandlerId",
  "PluginId",
  "OptionsIncludeOrgIdInId",
  "OptionsIsPkceEnabled",
  "OptionsSendAccessTokenInHeader",
  "OptionsSendClientCredentialsInHeader",
  "OptionsSendSecretInApis",
] as const;

const optionalString = (body: SfRecord, key: string): string | null => {
  if (!(key in body)) {
    return null;
  }
  const value = body[key];
  if (value === null) {
    return null;
  }
  return typeof value === "string" ? value : null;
};

const fromBody = (id: string, body: SfRecord, existingRow?: SfRecord): SfRecord => ({
  DeveloperName: typeof body.DeveloperName === "string" ? body.DeveloperName : (existingRow?.DeveloperName ?? ""),
  FriendlyName: typeof body.FriendlyName === "string" ? body.FriendlyName : (existingRow?.FriendlyName ?? ""),
  ProviderType: typeof body.ProviderType === "string" ? body.ProviderType : (existingRow?.ProviderType ?? ""),
  ConsumerKey: "ConsumerKey" in body ? optionalString(body, "ConsumerKey") : (existingRow?.ConsumerKey ?? null),
  EcKey: "EcKey" in body ? optionalString(body, "EcKey") : (existingRow?.EcKey ?? null),
  AuthorizeUrl: "AuthorizeUrl" in body ? optionalString(body, "AuthorizeUrl") : (existingRow?.AuthorizeUrl ?? null),
  TokenUrl: "TokenUrl" in body ? optionalString(body, "TokenUrl") : (existingRow?.TokenUrl ?? null),
  UserInfoUrl: "UserInfoUrl" in body ? optionalString(body, "UserInfoUrl") : (existingRow?.UserInfoUrl ?? null),
  DefaultScopes: "DefaultScopes" in body ? optionalString(body, "DefaultScopes") : (existingRow?.DefaultScopes ?? null),
  ErrorUrl: "ErrorUrl" in body ? optionalString(body, "ErrorUrl") : (existingRow?.ErrorUrl ?? null),
  IconUrl: "IconUrl" in body ? optionalString(body, "IconUrl") : (existingRow?.IconUrl ?? null),
  IdTokenIssuer: "IdTokenIssuer" in body ? optionalString(body, "IdTokenIssuer") : (existingRow?.IdTokenIssuer ?? null),
  LogoutUrl: "LogoutUrl" in body ? optionalString(body, "LogoutUrl") : (existingRow?.LogoutUrl ?? null),
  AppleTeam: "AppleTeam" in body ? optionalString(body, "AppleTeam") : (existingRow?.AppleTeam ?? null),
  CustomMetadataTypeRecord:
    "CustomMetadataTypeRecord" in body
      ? optionalString(body, "CustomMetadataTypeRecord")
      : (existingRow?.CustomMetadataTypeRecord ?? null),
  ExecutionUserId:
    "ExecutionUserId" in body ? optionalString(body, "ExecutionUserId") : (existingRow?.ExecutionUserId ?? null),
  RegistrationHandlerId:
    "RegistrationHandlerId" in body
      ? optionalString(body, "RegistrationHandlerId")
      : (existingRow?.RegistrationHandlerId ?? null),
  PluginId: "PluginId" in body ? optionalString(body, "PluginId") : (existingRow?.PluginId ?? null),
  OptionsIncludeOrgIdInId:
    typeof body.OptionsIncludeOrgIdInId === "boolean"
      ? body.OptionsIncludeOrgIdInId
      : (existingRow?.OptionsIncludeOrgIdInId ?? false),
  OptionsIsPkceEnabled:
    typeof body.OptionsIsPkceEnabled === "boolean"
      ? body.OptionsIsPkceEnabled
      : (existingRow?.OptionsIsPkceEnabled ?? false),
  OptionsSendAccessTokenInHeader:
    typeof body.OptionsSendAccessTokenInHeader === "boolean"
      ? body.OptionsSendAccessTokenInHeader
      : (existingRow?.OptionsSendAccessTokenInHeader ?? false),
  OptionsSendClientCredentialsInHeader:
    typeof body.OptionsSendClientCredentialsInHeader === "boolean"
      ? body.OptionsSendClientCredentialsInHeader
      : (existingRow?.OptionsSendClientCredentialsInHeader ?? false),
  OptionsSendSecretInApis:
    typeof body.OptionsSendSecretInApis === "boolean"
      ? body.OptionsSendSecretInApis
      : (existingRow?.OptionsSendSecretInApis ?? true),
  Id: id,
});

const presentedSecret = (ctx: OrgContext, id: string): string | null => {
  const secret = ctx.auth.secrets.get(id) ?? null;
  if (secret === null || ctx.auth.readback === "omit") {
    return null;
  }
  if (ctx.auth.readback === "plaintext") {
    return secret;
  }
  if (ctx.auth.readback === "mask") {
    return "********";
  }
  return CONSUMER_SECRET_PLACEHOLDER;
};

export const authProviderView = (ctx: OrgContext, row: SfRecord): SfRecord => {
  const id = String(row.Id);
  const executionUser =
    typeof row.ExecutionUserId === "string" ? ctx.store.get("User", row.ExecutionUserId) : undefined;
  const registrationHandler =
    typeof row.RegistrationHandlerId === "string" ? ctx.store.get("ApexClass", row.RegistrationHandlerId) : undefined;
  const plugin = typeof row.PluginId === "string" ? ctx.store.get("ApexClass", row.PluginId) : undefined;
  return {
    ...row,
    ConsumerSecret: presentedSecret(ctx, id),
    LinkKickoffUrl: `https://mock.example/auth/link/${String(row.DeveloperName)}`,
    OauthKickoffUrl: `https://mock.example/auth/oauth/${String(row.DeveloperName)}`,
    SsoKickoffUrl: `https://mock.example/auth/sso/${String(row.DeveloperName)}`,
    ExecutionUser: executionUser === undefined ? null : { Username: executionUser.Username },
    RegistrationHandler: registrationHandler === undefined ? null : { Name: registrationHandler.Name },
    Plugin: plugin === undefined ? null : { Name: plugin.Name },
  };
};

const referencesExist = (ctx: OrgContext, row: SfRecord): boolean => {
  if (typeof row.ExecutionUserId === "string" && ctx.store.get("User", row.ExecutionUserId) === undefined) {
    return false;
  }
  if (
    typeof row.RegistrationHandlerId === "string" &&
    ctx.store.get("ApexClass", row.RegistrationHandlerId) === undefined
  ) {
    return false;
  }
  if (typeof row.PluginId === "string" && ctx.store.get("ApexClass", row.PluginId) === undefined) {
    return false;
  }
  return true;
};

export const authProvider: SObjectHandler = {
  name: "AuthProvider",
  idPrefix: "0SO",
  fields: FIELDS,
  present: (row, ctx) => authProviderView(ctx, row),
  handle(call) {
    const { ctx, method, body } = call;
    if (method === "POST") {
      if (body === undefined) {
        return failure(400, "REQUIRED_FIELD_MISSING", "Required fields missing");
      }
      if (
        typeof body.DeveloperName !== "string" ||
        typeof body.FriendlyName !== "string" ||
        typeof body.ProviderType !== "string"
      ) {
        return failure(400, "REQUIRED_FIELD_MISSING", "DeveloperName, FriendlyName, and ProviderType are required");
      }
      if (ctx.store.list("AuthProvider").some((provider) => provider.DeveloperName === body.DeveloperName)) {
        return failure(400, "DUPLICATE_DEVELOPER_NAME", "duplicate developer name");
      }
      if ("ConsumerSecret" in body) {
        const submitted = body.ConsumerSecret;
        if (submitted === CONSUMER_SECRET_PLACEHOLDER || (typeof submitted === "string" && /^\*+$/.test(submitted))) {
          return failure(400, "INVALID_INPUT", "ConsumerSecret placeholder is not a secret");
        }
      }
      const id = ctx.store.nextId("0SO");
      const createdRow = fromBody(id, body);
      if (!referencesExist(ctx, createdRow)) {
        return failure(400, "INVALID_CROSS_REFERENCE_KEY", "invalid cross reference id");
      }
      ctx.store.seed("AuthProvider", id, createdRow);
      ctx.auth.secrets.set(id, typeof body.ConsumerSecret === "string" ? body.ConsumerSecret : null);
      return created(id);
    }
    const loaded = existing(ctx, "AuthProvider", call.id, 404);
    if ("result" in loaded) {
      return loaded.result;
    }
    const id = String(loaded.row.Id);
    if (method === "GET") {
      return ok(authProviderView(ctx, loaded.row));
    }
    if (method === "PATCH" && body !== undefined) {
      if ("ConsumerSecret" in body) {
        return failure(400, "INVALID_FIELD_FOR_INSERT_UPDATE", "ConsumerSecret is not updateable");
      }
      const next = fromBody(id, body, loaded.row);
      if (!referencesExist(ctx, next)) {
        return failure(400, "INVALID_CROSS_REFERENCE_KEY", "invalid cross reference id");
      }
      ctx.store.seed("AuthProvider", id, next);
      return noContent();
    }
    if (method === "DELETE") {
      ctx.store.remove("AuthProvider", id);
      ctx.auth.secrets.delete(id);
      return noContent();
    }
    return undefined;
  },
};
