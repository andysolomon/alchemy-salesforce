import { Resource, type Input, type Resource as ResourceInstance } from "alchemy";
import { isResolved } from "alchemy/Diff";
import * as Provider from "alchemy/Provider";
import * as Effect from "effect/Effect";
import type * as Redacted from "effect/Redacted";
import { queryRecords, request, sobjectPath } from "./api.js";
import {
  authProviderSecretDigest,
  authProviderSecretErrorFor,
  authProviderSecretValues,
  authProviderSecretsFor,
  isConsumerSecretPlaceholder,
  materializeAuthProviderSecrets,
  rememberAuthProviderSecretError,
  rememberAuthProviderSecrets,
  type AuthProviderSecretMaterial,
} from "./authProviderSecrets.js";
import { asRecord, stringField } from "./connect.js";
import { connectionFor, targetOrgChanged, type ResolvedConnection } from "./connection.js";
import { isNotFound, redactApiError, SalesforceApiError, SalesforceValidationError } from "./errors.js";
import { sha256Hex } from "./hash.js";
import { soqlString } from "./soql.js";

/**
 * REST sObject `AuthProvider` (create, update, delete, query).
 *
 * `ConsumerSecret` is create-only. After it is set, REST will not update it,
 * and Metadata retrieve exports the placeholder `Placeholder_Value` instead of
 * the secret. The placeholder is never stored and never sent back.
 *
 * The consumer key, consumer secret, and Apple `EcKey` stay in process memory.
 * State stores SHA-256 digests. `readMetadata` is not used.
 *
 * Field names and limits follow the AuthProvider object reference and the
 * metadata type, API 27.0 through 68.0:
 * https://developer.salesforce.com/docs/platform/object-reference/references/standard-objects/object-authprovider.html
 * https://developer.salesforce.com/docs/platform/api-metadata/references/meta-types/metadata-authprovider.html
 */

export const AUTH_PROVIDER_TYPES = [
  "Apple",
  "Bitbucket",
  "CommerceCloudAccountManager",
  "Confluence3LO",
  "Custom",
  "Facebook",
  "GitHub",
  "Google",
  "Janrain",
  "LinkedIn",
  "Microsoft",
  "MicrosoftACS",
  "MuleSoftAnypointPlatform",
  "OpenIdConnect",
  "Salesforce",
  "Slack",
  "Twitter",
] as const;

export type AuthProviderType = (typeof AUTH_PROVIDER_TYPES)[number];

/** `OptionsIsPkceEnabled` applies only to these provider types. */
export const PKCE_PROVIDER_TYPES = [
  "Custom",
  "Facebook",
  "Google",
  "Microsoft",
  "OpenIdConnect",
  "Salesforce",
] as const;

const SOBJECT = "AuthProvider";
const DEVELOPER_NAME_MAX = 32;
const FRIENDLY_NAME_MAX = 32;

export interface AuthProviderInput {
  /** sf alias of the org that owns this row. Omit for the default org. */
  readonly targetOrg?: Input<string>;
  /** `DeveloperName` (URL suffix). At most 32 characters. */
  readonly developerName: string;
  /** `FriendlyName`. At most 32 characters. */
  readonly friendlyName: string;
  readonly providerType: AuthProviderType;
  /** `ConsumerKey`. Held in memory. State stores `consumerKeySha256`. */
  readonly consumerKey?: string | Redacted.Redacted<string>;
  /** `ConsumerSecret`. Held in memory. Sent on create only. State stores a digest. */
  readonly consumerSecret?: string | Redacted.Redacted<string>;
  /** Apple `EcKey`. Held in memory. State stores `ecKeySha256`. */
  readonly ecKey?: string | Redacted.Redacted<string>;
  readonly authorizeUrl?: string;
  readonly tokenUrl?: string;
  readonly userInfoUrl?: string;
  readonly defaultScopes?: string;
  readonly errorUrl?: string;
  readonly iconUrl?: string;
  /** `https:` URI. OpenID Connect and Microsoft validate `id_token` against it. */
  readonly idTokenIssuer?: string;
  readonly logoutUrl?: string;
  /** 10-character Apple team id. Required for `Apple`. */
  readonly appleTeam?: string;
  /** Required for `Custom`. The sObject field length is 15. */
  readonly customMetadataTypeRecord?: string;
  /** `User.Username`, stored as `ExecutionUserId`. Required with `registrationHandler`. */
  readonly executionUser?: string;
  /** Existing Apex class that implements `Auth.RegistrationHandler`. */
  readonly registrationHandler?: string;
  /** Existing Apex class that extends `Auth.AuthProviderPluginClass`. Required for `Custom`. */
  readonly plugin?: string;
  /** `OptionsIncludeOrgIdInId`. Once true, Salesforce does not allow false. */
  readonly includeOrgIdInIdentifier?: boolean;
  /** `OptionsIsPkceEnabled`. */
  readonly pkceEnabled?: boolean;
  /** `OptionsSendAccessTokenInHeader`. */
  readonly sendAccessTokenInHeader?: boolean;
  /** `OptionsSendClientCredentialsInHeader`. */
  readonly sendClientCredentialsInHeader?: boolean;
  /**
   * `OptionsSendSecretInApis`. Defaults to true. Metadata retrieve still
   * returns a placeholder, and this provider never writes that placeholder.
   */
  readonly sendSecretInApis?: boolean;
}

export interface AuthProviderProps {
  readonly targetOrg?: string;
  readonly developerName: string;
  readonly friendlyName: string;
  readonly providerType: AuthProviderType;
  readonly consumerKeySha256: string | null;
  readonly consumerSecretSha256: string | null;
  readonly ecKeySha256: string | null;
  readonly authorizeUrl?: string;
  readonly tokenUrl?: string;
  readonly userInfoUrl?: string;
  readonly defaultScopes?: string;
  readonly errorUrl?: string;
  readonly iconUrl?: string;
  readonly idTokenIssuer?: string;
  readonly logoutUrl?: string;
  readonly appleTeam?: string;
  readonly customMetadataTypeRecord?: string;
  readonly executionUser?: string;
  readonly registrationHandler?: string;
  readonly plugin?: string;
  readonly includeOrgIdInIdentifier: boolean;
  readonly pkceEnabled: boolean;
  readonly sendAccessTokenInHeader: boolean;
  readonly sendClientCredentialsInHeader: boolean;
  readonly sendSecretInApis: boolean;
}

export interface AuthProviderAttributes {
  readonly id: string;
  readonly developerName: string;
  readonly friendlyName: string;
  readonly providerType: string;
  readonly consumerKeySha256: string | null;
  /** Digest of the secret this stack holds. Never the placeholder, never the secret. */
  readonly consumerSecretSha256: string | null;
  readonly ecKeySha256: string | null;
  readonly authorizeUrl: string | null;
  readonly tokenUrl: string | null;
  readonly userInfoUrl: string | null;
  readonly defaultScopes: string | null;
  readonly errorUrl: string | null;
  readonly iconUrl: string | null;
  readonly idTokenIssuer: string | null;
  readonly logoutUrl: string | null;
  readonly appleTeam: string | null;
  readonly customMetadataTypeRecord: string | null;
  readonly executionUserId: string | null;
  readonly registrationHandlerId: string | null;
  readonly pluginId: string | null;
  readonly includeOrgIdInIdentifier: boolean;
  readonly pkceEnabled: boolean;
  readonly sendAccessTokenInHeader: boolean;
  readonly sendClientCredentialsInHeader: boolean;
  readonly sendSecretInApis: boolean;
  /** Read-only. Salesforce generates this URL. */
  readonly linkKickoffUrl: string | null;
  /** Read-only. Salesforce generates this URL. */
  readonly oauthKickoffUrl: string | null;
  /** Read-only. Salesforce generates this URL. */
  readonly ssoKickoffUrl: string | null;
  readonly targetOrg: string | null;
}

export type AuthProvider = ResourceInstance<"Salesforce.AuthProvider", AuthProviderProps, AuthProviderAttributes>;

export const AuthProviderResource = Resource<AuthProvider>("Salesforce.AuthProvider");

interface NormalizedProvider extends AuthProviderProps {}

interface ResolvedIds {
  readonly executionUserId: string | undefined;
  readonly registrationHandlerId: string | undefined;
  readonly pluginId: string | undefined;
}

type SecretObservation = "absent" | "placeholder" | "present";

interface LiveAuthProvider {
  readonly id: string;
  readonly developerName: string;
  readonly friendlyName: string;
  readonly providerType: string;
  readonly consumerKeySha256: string | null;
  readonly ecKeySha256: string | null;
  readonly secretObservation: SecretObservation;
  /** SHA-256 of a real secret returned by retrieve. Null for a placeholder or an omission. */
  readonly presentedSecretSha256: string | null;
  readonly authorizeUrl: string | undefined;
  readonly tokenUrl: string | undefined;
  readonly userInfoUrl: string | undefined;
  readonly defaultScopes: string | undefined;
  readonly errorUrl: string | undefined;
  readonly iconUrl: string | undefined;
  readonly idTokenIssuer: string | undefined;
  readonly logoutUrl: string | undefined;
  readonly appleTeam: string | undefined;
  readonly customMetadataTypeRecord: string | undefined;
  readonly executionUserId: string | undefined;
  readonly registrationHandlerId: string | undefined;
  readonly pluginId: string | undefined;
  readonly includeOrgIdInIdentifier: boolean;
  readonly pkceEnabled: boolean;
  readonly sendAccessTokenInHeader: boolean;
  readonly sendClientCredentialsInHeader: boolean;
  readonly sendSecretInApis: boolean;
  readonly linkKickoffUrl: string | null;
  readonly oauthKickoffUrl: string | null;
  readonly ssoKickoffUrl: string | null;
}

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "::1"]);

const isProviderType = (value: string): value is AuthProviderType =>
  (AUTH_PROVIDER_TYPES as readonly string[]).includes(value);

const isPkceType = (value: AuthProviderType): boolean =>
  (PKCE_PROVIDER_TYPES as readonly string[]).includes(value);

const validation = (message: string) => Effect.fail(new SalesforceValidationError({ message }));

const optionalText = (value: string | undefined): string | undefined => {
  if (value === undefined) {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length === 0 ? undefined : trimmed;
};

const isDeveloperName = (name: string): boolean =>
  /^[A-Za-z][A-Za-z0-9_]*$/.test(name) &&
  !name.includes("__") &&
  !name.endsWith("_") &&
  name.length <= DEVELOPER_NAME_MAX;

const assertUrl = (
  value: string,
  label: string,
  max: number,
  mode: "https" | "any-http",
): Effect.Effect<string, SalesforceValidationError> => {
  const trimmed = value.trim();
  if (trimmed.length > max) {
    return validation(`${label} must be at most ${max} characters.`);
  }
  if (trimmed.startsWith("/") && mode === "https" && !trimmed.includes("..") && !/\s/.test(trimmed)) {
    return Effect.succeed(trimmed);
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return validation(`${label} must be an absolute http(s) URL.`);
  }
  if (parsed.username !== "" || parsed.password !== "") {
    return validation(`${label} must not include URL credentials.`);
  }
  const localhost = LOCAL_HOSTS.has(parsed.hostname);
  if (mode === "https") {
    if (parsed.protocol === "https:" || (parsed.protocol === "http:" && localhost)) {
      return Effect.succeed(trimmed);
    }
    return validation(`${label} must be an https URL.`);
  }
  if (parsed.protocol === "https:" || parsed.protocol === "http:") {
    return Effect.succeed(trimmed);
  }
  return validation(`${label} must be an absolute http or https URL.`);
};

const assertHttpsIssuer = (value: string): Effect.Effect<string, SalesforceValidationError> => {
  const trimmed = value.trim();
  if (trimmed.length > 1024) {
    return validation("idTokenIssuer must be at most 1024 characters.");
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return validation("idTokenIssuer must be an https URI.");
  }
  if (parsed.protocol !== "https:" || parsed.username !== "" || parsed.password !== "") {
    return validation("idTokenIssuer must be an https URI with no credentials.");
  }
  return Effect.succeed(trimmed);
};

/**
 * Props Alchemy will persist. Secret strings are not accepted here; pass them
 * to `Salesforce.AuthProvider`, which keeps them off this object.
 */
export const normalizeAuthProvider = (
  props: Omit<AuthProviderInput, "consumerKey" | "consumerSecret" | "ecKey">,
  secrets: AuthProviderSecretMaterial,
): Effect.Effect<NormalizedProvider, SalesforceValidationError> =>
  Effect.gen(function* () {
    const developerName = props.developerName.trim();
    if (!isDeveloperName(developerName)) {
      return yield* validation(
        `AuthProvider developerName '${props.developerName}' must start with a letter, ` +
          "use letters, numbers, and single underscores, and be at most 32 characters.",
      );
    }
    const friendlyName = props.friendlyName.trim();
    if (friendlyName.length === 0 || friendlyName.length > FRIENDLY_NAME_MAX || /[\u0000-\u001f]/.test(friendlyName)) {
      return yield* validation("AuthProvider friendlyName must be 1 to 32 characters.");
    }
    if (!isProviderType(props.providerType)) {
      return yield* validation(
        `AuthProvider providerType '${String(props.providerType)}' is not supported. ` +
          `Use ${AUTH_PROVIDER_TYPES.join(", ")}.`,
      );
    }
    const providerType = props.providerType;
    const authorizeUrl =
      props.authorizeUrl === undefined
        ? undefined
        : yield* assertUrl(props.authorizeUrl, "authorizeUrl", 1024, "https");
    const tokenUrl =
      props.tokenUrl === undefined ? undefined : yield* assertUrl(props.tokenUrl, "tokenUrl", 1024, "https");
    const userInfoUrl =
      props.userInfoUrl === undefined
        ? undefined
        : yield* assertUrl(props.userInfoUrl, "userInfoUrl", 1024, "https");
    const defaultScopes = optionalText(props.defaultScopes);
    if (defaultScopes !== undefined && defaultScopes.length > 256) {
      return yield* validation("defaultScopes must be at most 256 characters.");
    }
    const errorUrl =
      props.errorUrl === undefined ? undefined : yield* assertUrl(props.errorUrl, "errorUrl", 500, "any-http");
    const iconUrl = props.iconUrl === undefined ? undefined : yield* assertUrl(props.iconUrl, "iconUrl", 1024, "https");
    const idTokenIssuer = props.idTokenIssuer === undefined ? undefined : yield* assertHttpsIssuer(props.idTokenIssuer);
    const logoutUrl =
      props.logoutUrl === undefined ? undefined : yield* assertUrl(props.logoutUrl, "logoutUrl", 1500, "any-http");
    const appleTeam = optionalText(props.appleTeam);
    if (appleTeam !== undefined && !/^[A-Za-z0-9]{10}$/.test(appleTeam)) {
      return yield* validation("appleTeam must be the 10-character Apple team id.");
    }
    const customMetadataTypeRecord = optionalText(props.customMetadataTypeRecord);
    if (customMetadataTypeRecord !== undefined && customMetadataTypeRecord.length > 15) {
      return yield* validation("customMetadataTypeRecord must be at most 15 characters.");
    }
    const executionUser = optionalText(props.executionUser);
    if (executionUser !== undefined && (executionUser.length > 80 || /\s/.test(executionUser))) {
      return yield* validation("executionUser must be a Username of 1 to 80 characters.");
    }
    const registrationHandler = optionalText(props.registrationHandler);
    const plugin = optionalText(props.plugin);
    for (const [label, name] of [
      ["registrationHandler", registrationHandler],
      ["plugin", plugin],
    ] as const) {
      if (name !== undefined && !/^[A-Za-z][A-Za-z0-9_]*$/.test(name)) {
        return yield* validation(`${label} must be an Apex class name.`);
      }
    }
    if (registrationHandler !== undefined && executionUser === undefined) {
      return yield* validation("executionUser is required when registrationHandler is set.");
    }
    const managed = [authorizeUrl, tokenUrl, userInfoUrl, defaultScopes, secrets.consumerKey, secrets.consumerSecret];
    const managedFieldSet =
      managed.some((value) => value !== undefined) &&
      (secrets.consumerKey === undefined || secrets.consumerSecret === undefined);
    if (managedFieldSet) {
      return yield* validation(
        "authorizeUrl, tokenUrl, userInfoUrl, defaultScopes, consumerKey, and consumerSecret " +
          "are a set. If any of them is set, both consumerKey and consumerSecret are required. " +
          "Leave them all blank for a Salesforce-managed auth provider.",
      );
    }
    const openIdMissingEndpoint =
      providerType === "OpenIdConnect" &&
      (authorizeUrl === undefined || tokenUrl === undefined || userInfoUrl === undefined);
    if (openIdMissingEndpoint) {
      return yield* validation("OpenIdConnect requires authorizeUrl, tokenUrl, and userInfoUrl.");
    }
    if (providerType === "Apple" && (appleTeam === undefined || secrets.ecKey === undefined)) {
      return yield* validation("Apple requires appleTeam and ecKey.");
    }
    if (providerType === "Custom" && (customMetadataTypeRecord === undefined || plugin === undefined)) {
      return yield* validation("Custom requires customMetadataTypeRecord and plugin.");
    }
    const pkceEnabled = props.pkceEnabled ?? false;
    if (pkceEnabled && !isPkceType(providerType)) {
      return yield* validation(
        `pkceEnabled is not supported for ${providerType}. Use ${PKCE_PROVIDER_TYPES.join(", ")}.`,
      );
    }
    const targetOrg = typeof props.targetOrg === "string" ? props.targetOrg : undefined;
    return {
      ...(targetOrg === undefined ? {} : { targetOrg }),
      developerName,
      friendlyName,
      providerType,
      consumerKeySha256: authProviderSecretDigest(secrets.consumerKey),
      consumerSecretSha256: authProviderSecretDigest(secrets.consumerSecret),
      ecKeySha256: authProviderSecretDigest(secrets.ecKey),
      ...(authorizeUrl === undefined ? {} : { authorizeUrl }),
      ...(tokenUrl === undefined ? {} : { tokenUrl }),
      ...(userInfoUrl === undefined ? {} : { userInfoUrl }),
      ...(defaultScopes === undefined ? {} : { defaultScopes }),
      ...(errorUrl === undefined ? {} : { errorUrl }),
      ...(iconUrl === undefined ? {} : { iconUrl }),
      ...(idTokenIssuer === undefined ? {} : { idTokenIssuer }),
      ...(logoutUrl === undefined ? {} : { logoutUrl }),
      ...(appleTeam === undefined ? {} : { appleTeam }),
      ...(customMetadataTypeRecord === undefined ? {} : { customMetadataTypeRecord }),
      ...(executionUser === undefined ? {} : { executionUser }),
      ...(registrationHandler === undefined ? {} : { registrationHandler }),
      ...(plugin === undefined ? {} : { plugin }),
      includeOrgIdInIdentifier: props.includeOrgIdInIdentifier ?? false,
      pkceEnabled,
      sendAccessTokenInHeader: props.sendAccessTokenInHeader ?? false,
      sendClientCredentialsInHeader: props.sendClientCredentialsInHeader ?? false,
      sendSecretInApis: props.sendSecretInApis ?? true,
    };
  });

const revalidate = (props: AuthProviderProps): Effect.Effect<NormalizedProvider, SalesforceValidationError> =>
  normalizeAuthProvider(props, {
    consumerKey: props.consumerKeySha256 === null ? undefined : "digest-checked-later",
    consumerSecret: props.consumerSecretSha256 === null ? undefined : "digest-checked-later",
    ecKey: props.ecKeySha256 === null ? undefined : "digest-checked-later",
  }).pipe(
    Effect.map((normalized) => ({
      ...normalized,
      ...(props.targetOrg === undefined ? {} : { targetOrg: props.targetOrg }),
      consumerKeySha256: props.consumerKeySha256,
      consumerSecretSha256: props.consumerSecretSha256,
      ecKeySha256: props.ecKeySha256,
    })),
  );

const declareProvider = (id: string, props: AuthProviderInput) =>
  Effect.gen(function* () {
    const secrets = yield* materializeAuthProviderSecrets(props).pipe(
      Effect.catchTag("SalesforceValidationError", (error) => {
        rememberAuthProviderSecretError(id, error.message);
        return Effect.fail(error);
      }),
    );
    const normalized = yield* normalizeAuthProvider(props, secrets).pipe(
      Effect.catchTag("SalesforceValidationError", (error) => {
        rememberAuthProviderSecretError(id, error.message);
        return Effect.fail(error);
      }),
    );
    rememberAuthProviderSecrets(id, secrets);
    return yield* AuthProviderResource(id, {
      ...(props.targetOrg === undefined ? {} : { targetOrg: props.targetOrg }),
      ...normalized,
      ...(typeof props.targetOrg === "string" ? { targetOrg: props.targetOrg } : {}),
    });
  });

export const AuthProvider = Object.assign(declareProvider, {
  Type: AuthProviderResource.Type,
  Provider: AuthProviderResource.Provider,
});

const apiError = (message: string, method: string, path: string, status = 0) =>
  new SalesforceApiError({ message, status, errorCode: undefined, method, path });

const textField = (record: Record<string, unknown>, key: string): string | undefined => {
  const value = stringField(record, key);
  if (value === undefined) {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length === 0 ? undefined : trimmed;
};

const boolField = (record: Record<string, unknown>, key: string, fallback: boolean): boolean => {
  const value = record[key];
  return typeof value === "boolean" ? value : fallback;
};

const hashOrNull = (value: string | undefined): string | null => (value === undefined ? null : sha256Hex(value));

/**
 * Copy the retrieve into a value that has no consumer key, secret, or EcKey.
 * A placeholder secret is classified and dropped. It is not hashed.
 */
const parseLive = (body: unknown): Effect.Effect<LiveAuthProvider, SalesforceApiError> => {
  const record = asRecord(body);
  if (record === undefined) {
    return Effect.fail(apiError(`${SOBJECT} retrieve was empty.`, "GET", `/sobjects/${SOBJECT}`, 200));
  }
  const id = textField(record, "Id");
  const developerName = textField(record, "DeveloperName");
  const friendlyName = textField(record, "FriendlyName");
  const providerType = textField(record, "ProviderType");
  if (id === undefined || developerName === undefined || friendlyName === undefined || providerType === undefined) {
    return Effect.fail(
      apiError(`${SOBJECT} record was missing Id, DeveloperName, FriendlyName, or ProviderType.`, "GET", `/sobjects/${SOBJECT}`, 200),
    );
  }
  const secret = record.ConsumerSecret;
  let secretObservation: SecretObservation = "absent";
  let presentedSecretSha256: string | null = null;
  if (typeof secret === "string" && secret.trim().length > 0) {
    if (isConsumerSecretPlaceholder(secret)) {
      secretObservation = "placeholder";
    } else {
      secretObservation = "present";
      presentedSecretSha256 = sha256Hex(secret);
    }
  }
  return Effect.succeed({
    id,
    developerName,
    friendlyName,
    providerType,
    consumerKeySha256: hashOrNull(textField(record, "ConsumerKey")),
    ecKeySha256: hashOrNull(textField(record, "EcKey")),
    secretObservation,
    presentedSecretSha256,
    authorizeUrl: textField(record, "AuthorizeUrl"),
    tokenUrl: textField(record, "TokenUrl"),
    userInfoUrl: textField(record, "UserInfoUrl"),
    defaultScopes: textField(record, "DefaultScopes"),
    errorUrl: textField(record, "ErrorUrl"),
    iconUrl: textField(record, "IconUrl"),
    idTokenIssuer: textField(record, "IdTokenIssuer"),
    logoutUrl: textField(record, "LogoutUrl"),
    appleTeam: textField(record, "AppleTeam"),
    customMetadataTypeRecord: textField(record, "CustomMetadataTypeRecord"),
    executionUserId: textField(record, "ExecutionUserId"),
    registrationHandlerId: textField(record, "RegistrationHandlerId"),
    pluginId: textField(record, "PluginId"),
    includeOrgIdInIdentifier: boolField(record, "OptionsIncludeOrgIdInId", false),
    pkceEnabled: boolField(record, "OptionsIsPkceEnabled", false),
    sendAccessTokenInHeader: boolField(record, "OptionsSendAccessTokenInHeader", false),
    sendClientCredentialsInHeader: boolField(record, "OptionsSendClientCredentialsInHeader", false),
    sendSecretInApis: boolField(record, "OptionsSendSecretInApis", true),
    linkKickoffUrl: textField(record, "LinkKickoffUrl") ?? null,
    oauthKickoffUrl: textField(record, "OauthKickoffUrl") ?? null,
    ssoKickoffUrl: textField(record, "SsoKickoffUrl") ?? null,
  });
};

const scrub = <A, E, R>(
  effect: Effect.Effect<A, E, R>,
  material: AuthProviderSecretMaterial | undefined,
): Effect.Effect<A, E, R> =>
  effect.pipe(
    Effect.mapError((error) =>
      error instanceof SalesforceApiError ? (redactApiError(error, authProviderSecretValues(material)) as E) : error,
    ),
  );

const findById = (connection: ResolvedConnection, id: string) =>
  Effect.gen(function* () {
    const result = yield* request(connection, {
      method: "GET",
      path: sobjectPath(connection.apiVersion, SOBJECT, id),
    }).pipe(
      Effect.catchTag("SalesforceApiError", (error) => (isNotFound(error) ? Effect.succeed(undefined) : Effect.fail(error))),
    );
    if (result === undefined) {
      return undefined;
    }
    return yield* parseLive(result.body);
  });

const findByName = (connection: ResolvedConnection, developerName: string) =>
  Effect.gen(function* () {
    const records = yield* queryRecords(
      connection,
      `SELECT Id FROM ${SOBJECT} WHERE DeveloperName = ${soqlString(developerName)}`,
    );
    if (records.length > 1) {
      return yield* validation(`More than one ${SOBJECT} matched DeveloperName '${developerName}'.`);
    }
    const id = records[0] === undefined ? undefined : textField(records[0], "Id");
    if (id === undefined) {
      return undefined;
    }
    return yield* findById(connection, id);
  });

const locate = (
  connection: ResolvedConnection,
  input: { readonly id: string | undefined; readonly developerName: string },
) =>
  Effect.gen(function* () {
    const byId = input.id === undefined ? undefined : yield* findById(connection, input.id);
    return byId ?? (yield* findByName(connection, input.developerName));
  });

const lookupId = (connection: ResolvedConnection, soql: string, label: string, name: string) =>
  Effect.gen(function* () {
    const records = yield* queryRecords(connection, soql);
    if (records.length === 0) {
      return yield* validation(`${label} '${name}' was not found. AuthProvider does not create it.`);
    }
    if (records.length > 1) {
      return yield* validation(`More than one ${label} matched '${name}'.`);
    }
    const id = records[0] === undefined ? undefined : textField(records[0], "Id");
    if (id === undefined) {
      return yield* Effect.fail(apiError(`${label} '${name}' was returned without an Id.`, "GET", "/query", 200));
    }
    return id;
  });

const resolveIds = (connection: ResolvedConnection, desired: NormalizedProvider) =>
  Effect.gen(function* () {
    const executionUserId =
      desired.executionUser === undefined
        ? undefined
        : yield* lookupId(
            connection,
            `SELECT Id FROM User WHERE Username = ${soqlString(desired.executionUser)}`,
            "User",
            desired.executionUser,
          );
    const registrationHandlerId =
      desired.registrationHandler === undefined
        ? undefined
        : yield* lookupId(
            connection,
            `SELECT Id FROM ApexClass WHERE Name = ${soqlString(desired.registrationHandler)}`,
            "Apex class",
            desired.registrationHandler,
          );
    const pluginId =
      desired.plugin === undefined
        ? undefined
        : yield* lookupId(
            connection,
            `SELECT Id FROM ApexClass WHERE Name = ${soqlString(desired.plugin)}`,
            "Apex class",
            desired.plugin,
          );
    return { executionUserId, registrationHandlerId, pluginId } satisfies ResolvedIds;
  });

const EMPTY_SECRETS: AuthProviderSecretMaterial = {
  consumerKey: undefined,
  consumerSecret: undefined,
  ecKey: undefined,
};

const digestMatches = (value: string | undefined, digest: string | null): boolean =>
  digest === null ? value === undefined : value !== undefined && sha256Hex(value) === digest;

/** Memory is required when a create must send a secret. Updates reuse it only for changed keys. */
const secretsForApply = (
  logicalId: string,
  desired: NormalizedProvider,
  creating: boolean,
): Effect.Effect<AuthProviderSecretMaterial, SalesforceValidationError> => {
  const error = authProviderSecretErrorFor(logicalId);
  if (error !== undefined) {
    return validation(error);
  }
  const material = authProviderSecretsFor(logicalId);
  const needsCreateValues =
    creating &&
    (desired.consumerKeySha256 !== null || desired.consumerSecretSha256 !== null || desired.ecKeySha256 !== null);
  if (material === undefined) {
    if (!needsCreateValues) {
      return Effect.succeed(EMPTY_SECRETS);
    }
    return validation(
      "AuthProvider consumer key, consumer secret, and EcKey are not in this process. " +
        "Declare them on Salesforce.AuthProvider. Values stay in memory for the apply and are not written to Alchemy state.",
    );
  }
  if (
    !digestMatches(material.consumerKey, desired.consumerKeySha256) ||
    !digestMatches(material.consumerSecret, desired.consumerSecretSha256) ||
    !digestMatches(material.ecKey, desired.ecKeySha256)
  ) {
    return validation(
      "The in-memory AuthProvider credentials do not match the digests for this resource. The values were not sent.",
    );
  }
  return Effect.succeed(material);
};

const assertIncludeOrgId = (live: LiveAuthProvider | undefined, desired: NormalizedProvider) => {
  if (live?.includeOrgIdInIdentifier === true && !desired.includeOrgIdInIdentifier) {
    return validation(
      "OptionsIncludeOrgIdInId cannot be disabled after it is enabled. " +
        `AuthProvider '${desired.developerName}' still has it enabled. No update was sent.`,
    );
  }
  return Effect.void;
};

const assertSecretChange = (
  live: LiveAuthProvider | undefined,
  desired: NormalizedProvider,
  previousDigest: string | null | undefined,
) => {
  if (live?.secretObservation === "present" && live.presentedSecretSha256 !== desired.consumerSecretSha256) {
    return validation(
      `AuthProvider '${desired.developerName}' returned a consumer secret that does not match this resource. ` +
        "The retrieved secret was not written to state and was not sent back.",
    );
  }
  if (live !== undefined && previousDigest !== undefined && previousDigest !== desired.consumerSecretSha256) {
    return validation(
      "ConsumerSecret cannot be changed after the auth provider is created. " +
        "REST accepts it on create only, and Metadata retrieve returns a placeholder that is not the secret. " +
        "The new value was not sent. Delete the auth provider and create it again to use a different secret.",
    );
  }
  if (live?.secretObservation === "absent" && desired.consumerSecretSha256 !== null && previousDigest === undefined) {
    return validation(
      "ConsumerSecret can only be set when the auth provider is created. " +
        `The existing '${desired.developerName}' row did not return a secret, so this value was not sent. ` +
        "Omit consumerSecret to adopt the row, or delete the row and create it again.",
    );
  }
  return Effect.void;
};

const putOptional = (body: Record<string, unknown>, key: string, value: string | undefined): void => {
  if (value !== undefined) {
    body[key] = value;
  }
};

const createBody = (
  desired: NormalizedProvider,
  ids: ResolvedIds,
  material: AuthProviderSecretMaterial,
): Record<string, unknown> => {
  const body: Record<string, unknown> = {
    DeveloperName: desired.developerName,
    FriendlyName: desired.friendlyName,
    ProviderType: desired.providerType,
    OptionsIncludeOrgIdInId: desired.includeOrgIdInIdentifier,
    OptionsIsPkceEnabled: desired.pkceEnabled,
    OptionsSendAccessTokenInHeader: desired.sendAccessTokenInHeader,
    OptionsSendClientCredentialsInHeader: desired.sendClientCredentialsInHeader,
    OptionsSendSecretInApis: desired.sendSecretInApis,
  };
  putOptional(body, "AuthorizeUrl", desired.authorizeUrl);
  putOptional(body, "TokenUrl", desired.tokenUrl);
  putOptional(body, "UserInfoUrl", desired.userInfoUrl);
  putOptional(body, "DefaultScopes", desired.defaultScopes);
  putOptional(body, "ErrorUrl", desired.errorUrl);
  putOptional(body, "IconUrl", desired.iconUrl);
  putOptional(body, "IdTokenIssuer", desired.idTokenIssuer);
  putOptional(body, "LogoutUrl", desired.logoutUrl);
  putOptional(body, "AppleTeam", desired.appleTeam);
  putOptional(body, "CustomMetadataTypeRecord", desired.customMetadataTypeRecord);
  putOptional(body, "ExecutionUserId", ids.executionUserId);
  putOptional(body, "RegistrationHandlerId", ids.registrationHandlerId);
  putOptional(body, "PluginId", ids.pluginId);
  putOptional(body, "ConsumerKey", material.consumerKey);
  putOptional(body, "EcKey", material.ecKey);
  if (material.consumerSecret !== undefined && !isConsumerSecretPlaceholder(material.consumerSecret)) {
    body.ConsumerSecret = material.consumerSecret;
  }
  return body;
};

const differs = (left: string | undefined, right: string | undefined): boolean => (left ?? "") !== (right ?? "");

const patchBody = (
  desired: NormalizedProvider,
  live: LiveAuthProvider,
  ids: ResolvedIds,
  material: AuthProviderSecretMaterial,
): Effect.Effect<Record<string, unknown>, SalesforceValidationError> => {
  const body: Record<string, unknown> = {};
  const setText = (field: string, next: string | undefined, current: string | undefined) => {
    if (!differs(next, current)) {
      return;
    }
    body[field] = next ?? null;
  };
  if (desired.developerName !== live.developerName) {
    body.DeveloperName = desired.developerName;
  }
  if (desired.friendlyName !== live.friendlyName) {
    body.FriendlyName = desired.friendlyName;
  }
  if (desired.providerType !== live.providerType) {
    body.ProviderType = desired.providerType;
  }
  setText("AuthorizeUrl", desired.authorizeUrl, live.authorizeUrl);
  setText("TokenUrl", desired.tokenUrl, live.tokenUrl);
  setText("UserInfoUrl", desired.userInfoUrl, live.userInfoUrl);
  setText("DefaultScopes", desired.defaultScopes, live.defaultScopes);
  setText("ErrorUrl", desired.errorUrl, live.errorUrl);
  setText("IconUrl", desired.iconUrl, live.iconUrl);
  setText("IdTokenIssuer", desired.idTokenIssuer, live.idTokenIssuer);
  setText("LogoutUrl", desired.logoutUrl, live.logoutUrl);
  setText("AppleTeam", desired.appleTeam, live.appleTeam);
  setText("CustomMetadataTypeRecord", desired.customMetadataTypeRecord, live.customMetadataTypeRecord);
  setText("ExecutionUserId", ids.executionUserId, live.executionUserId);
  setText("RegistrationHandlerId", ids.registrationHandlerId, live.registrationHandlerId);
  setText("PluginId", ids.pluginId, live.pluginId);
  if (desired.includeOrgIdInIdentifier !== live.includeOrgIdInIdentifier) {
    body.OptionsIncludeOrgIdInId = desired.includeOrgIdInIdentifier;
  }
  if (desired.pkceEnabled !== live.pkceEnabled) {
    body.OptionsIsPkceEnabled = desired.pkceEnabled;
  }
  if (desired.sendAccessTokenInHeader !== live.sendAccessTokenInHeader) {
    body.OptionsSendAccessTokenInHeader = desired.sendAccessTokenInHeader;
  }
  if (desired.sendClientCredentialsInHeader !== live.sendClientCredentialsInHeader) {
    body.OptionsSendClientCredentialsInHeader = desired.sendClientCredentialsInHeader;
  }
  if (desired.sendSecretInApis !== live.sendSecretInApis) {
    body.OptionsSendSecretInApis = desired.sendSecretInApis;
  }
  if (desired.consumerKeySha256 !== live.consumerKeySha256) {
    if (desired.consumerKeySha256 !== null && material.consumerKey === undefined) {
      return validation("consumerKey is not in this process, so the key was not sent.");
    }
    body.ConsumerKey = material.consumerKey ?? null;
  }
  if (desired.ecKeySha256 !== live.ecKeySha256) {
    if (desired.ecKeySha256 !== null && material.ecKey === undefined) {
      return validation("ecKey is not in this process, so the key was not sent.");
    }
    body.EcKey = material.ecKey ?? null;
  }
  delete body.ConsumerSecret;
  return Effect.succeed(body);
};

const optionalAttribute = (value: string | undefined): string | null => value ?? null;

const attributesFrom = (
  live: LiveAuthProvider,
  desired: NormalizedProvider,
  secretDigest: string | null,
): AuthProviderAttributes => ({
  id: live.id,
  developerName: live.developerName,
  friendlyName: live.friendlyName,
  providerType: live.providerType,
  consumerKeySha256: live.consumerKeySha256,
  consumerSecretSha256: secretDigest,
  ecKeySha256: live.ecKeySha256,
  authorizeUrl: optionalAttribute(live.authorizeUrl),
  tokenUrl: optionalAttribute(live.tokenUrl),
  userInfoUrl: optionalAttribute(live.userInfoUrl),
  defaultScopes: optionalAttribute(live.defaultScopes),
  errorUrl: optionalAttribute(live.errorUrl),
  iconUrl: optionalAttribute(live.iconUrl),
  idTokenIssuer: optionalAttribute(live.idTokenIssuer),
  logoutUrl: optionalAttribute(live.logoutUrl),
  appleTeam: optionalAttribute(live.appleTeam),
  customMetadataTypeRecord: optionalAttribute(live.customMetadataTypeRecord),
  executionUserId: optionalAttribute(live.executionUserId),
  registrationHandlerId: optionalAttribute(live.registrationHandlerId),
  pluginId: optionalAttribute(live.pluginId),
  includeOrgIdInIdentifier: live.includeOrgIdInIdentifier,
  pkceEnabled: live.pkceEnabled,
  sendAccessTokenInHeader: live.sendAccessTokenInHeader,
  sendClientCredentialsInHeader: live.sendClientCredentialsInHeader,
  sendSecretInApis: live.sendSecretInApis,
  linkKickoffUrl: live.linkKickoffUrl,
  oauthKickoffUrl: live.oauthKickoffUrl,
  ssoKickoffUrl: live.ssoKickoffUrl,
  targetOrg: desired.targetOrg ?? null,
});

const storedSecretDigest = (live: LiveAuthProvider, stored: string | null): string | null =>
  live.secretObservation === "present" ? live.presentedSecretSha256 : stored;

const assertHashes = (live: LiveAuthProvider, desired: NormalizedProvider) => {
  if (live.consumerKeySha256 !== desired.consumerKeySha256) {
    return Effect.fail(
      apiError(
        `AuthProvider '${desired.developerName}' consumer key does not match the digest for this resource. ` +
          "The key is not included in this error.",
        "GET",
        `/sobjects/${SOBJECT}/${live.id}`,
        200,
      ),
    );
  }
  if (live.ecKeySha256 !== desired.ecKeySha256) {
    return Effect.fail(
      apiError(
        `AuthProvider '${desired.developerName}' EcKey does not match the digest for this resource. ` +
          "The key is not included in this error.",
        "GET",
        `/sobjects/${SOBJECT}/${live.id}`,
        200,
      ),
    );
  }
  return Effect.void;
};

const isDuplicate = (error: SalesforceApiError): boolean =>
  error.errorCode === "DUPLICATE_DEVELOPER_NAME" || error.errorCode === "DUPLICATE_VALUE";

const createdId = (body: unknown): string | undefined => {
  const id = asRecord(body)?.id;
  return typeof id === "string" ? id : undefined;
};

const LIST_FIELDS = [
  "Id",
  "DeveloperName",
  "FriendlyName",
  "ProviderType",
  "ConsumerKey",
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
  "PluginId",
  "RegistrationHandlerId",
  "OptionsIncludeOrgIdInId",
  "OptionsIsPkceEnabled",
  "OptionsSendAccessTokenInHeader",
  "OptionsSendClientCredentialsInHeader",
  "OptionsSendSecretInApis",
  "LinkKickoffUrl",
  "OauthKickoffUrl",
  "SsoKickoffUrl",
].join(", ");

/**
 * Nuke is skipped. Auth providers are not tagged with an Alchemy owner.
 * `list` reads the default org and returns digests, never the key or secret.
 */
export const AuthProviderProvider = Provider.succeed(
  AuthProviderResource,
  AuthProviderResource.Provider.of({
    stables: ["id"],
    nuke: { skip: true },
    diff: (input) =>
      Effect.gen(function* () {
        if (!isResolved(input.news) || input.olds === undefined) {
          return undefined;
        }
        if (targetOrgChanged(input.olds.targetOrg, input.news.targetOrg)) {
          return { action: "replace" as const, deleteFirst: true };
        }
        if (input.olds.consumerSecretSha256 !== input.news.consumerSecretSha256) {
          return yield* validation(
            "ConsumerSecret cannot be changed after the auth provider is created. " +
              "REST accepts it on create only, and Metadata retrieve returns a placeholder that is not the secret. " +
              "The new value was not sent. Delete the auth provider and create it again to use a different secret.",
          );
        }
        if (input.olds.includeOrgIdInIdentifier && !input.news.includeOrgIdInIdentifier) {
          return yield* validation(
            "OptionsIncludeOrgIdInId cannot be disabled after it is enabled. No update was sent.",
          );
        }
        return undefined;
      }),
    read: (input) =>
      Effect.gen(function* () {
        const connection = yield* connectionFor(input.olds.targetOrg);
        const live = yield* locate(connection, { id: input.output?.id, developerName: input.olds.developerName });
        if (live === undefined) {
          return undefined;
        }
        return attributesFrom(live, input.olds, storedSecretDigest(live, input.olds.consumerSecretSha256));
      }),
    observe: (input) =>
      Effect.gen(function* () {
        if (!isResolved(input.news)) {
          return undefined;
        }
        const connection = yield* connectionFor(input.news.targetOrg);
        const live = yield* findByName(connection, input.news.developerName);
        if (live === undefined) {
          return undefined;
        }
        const remembered = authProviderSecretsFor(input.id);
        const digest =
          live.secretObservation === "present"
            ? live.presentedSecretSha256
            : authProviderSecretDigest(remembered?.consumerSecret);
        return attributesFrom(live, input.news, digest);
      }),
    list: () =>
      Effect.gen(function* () {
        const connection = yield* connectionFor(undefined);
        const records = yield* queryRecords(connection, `SELECT ${LIST_FIELDS} FROM ${SOBJECT}`);
        const parsed = yield* Effect.forEach(records, (record) => parseLive(record));
        return parsed.map((live) =>
          attributesFrom(
            live,
            {
              developerName: live.developerName,
              friendlyName: live.friendlyName,
              providerType: isProviderType(live.providerType) ? live.providerType : "Salesforce",
              consumerKeySha256: live.consumerKeySha256,
              consumerSecretSha256: null,
              ecKeySha256: live.ecKeySha256,
              includeOrgIdInIdentifier: live.includeOrgIdInIdentifier,
              pkceEnabled: live.pkceEnabled,
              sendAccessTokenInHeader: live.sendAccessTokenInHeader,
              sendClientCredentialsInHeader: live.sendClientCredentialsInHeader,
              sendSecretInApis: live.sendSecretInApis,
            },
            null,
          ),
        );
      }),
    reconcile: (input) =>
      Effect.gen(function* () {
        const desired = yield* revalidate(input.news);
        const known = authProviderSecretsFor(input.id);
        return yield* scrub(
          Effect.gen(function* () {
            const connection = yield* connectionFor(desired.targetOrg);
            let live = yield* locate(connection, {
              id: input.output?.id,
              developerName: desired.developerName,
            });
            const material = yield* secretsForApply(input.id, desired, live === undefined);
            yield* assertIncludeOrgId(live, desired);
            yield* assertSecretChange(live, desired, input.output?.consumerSecretSha256);
            const ids = yield* resolveIds(connection, desired);
            if (live === undefined) {
              const created = yield* request(connection, {
                method: "POST",
                path: sobjectPath(connection.apiVersion, SOBJECT),
                body: createBody(desired, ids, material),
              }).pipe(
                Effect.catchTag("SalesforceApiError", (error) =>
                  isDuplicate(error) ? Effect.succeed(undefined) : Effect.fail(error),
                ),
              );
              live = yield* locate(connection, {
                id: created === undefined ? undefined : createdId(created.body),
                developerName: desired.developerName,
              });
              if (live === undefined) {
                return yield* Effect.fail(
                  apiError(`${SOBJECT} '${desired.developerName}' was not found after create.`, "POST", `/sobjects/${SOBJECT}`),
                );
              }
              yield* assertSecretChange(live, desired, input.output?.consumerSecretSha256);
            }
            const body = yield* patchBody(desired, live, ids, material);
            if (Object.keys(body).length > 0) {
              yield* request(connection, {
                method: "PATCH",
                path: sobjectPath(connection.apiVersion, SOBJECT, live.id),
                body,
              });
              const reloaded = yield* findById(connection, live.id);
              if (reloaded === undefined) {
                return yield* Effect.fail(
                  apiError(`${SOBJECT} ${live.id} disappeared after update.`, "GET", `/sobjects/${SOBJECT}/${live.id}`, 404),
                );
              }
              live = reloaded;
            }
            yield* assertHashes(live, desired);
            if (live.secretObservation === "present" && live.presentedSecretSha256 !== desired.consumerSecretSha256) {
              return yield* validation(
                `AuthProvider '${desired.developerName}' returned a consumer secret that does not match this resource. ` +
                  "The retrieved secret was not written to state and was not sent back.",
              );
            }
            return attributesFrom(live, desired, desired.consumerSecretSha256);
          }),
          known,
        );
      }),
    delete: (input) =>
      Effect.gen(function* () {
        const connection = yield* connectionFor(input.olds.targetOrg);
        const remove = (id: string) =>
          request(connection, {
            method: "DELETE",
            path: sobjectPath(connection.apiVersion, SOBJECT, id),
          }).pipe(
            Effect.as("deleted" as const),
            Effect.catchTag("SalesforceApiError", (error) =>
              isNotFound(error) ? Effect.succeed("missing" as const) : Effect.fail(error),
            ),
          );
        if ((yield* remove(input.output.id)) === "deleted") {
          return;
        }
        const named = yield* queryRecords(
          connection,
          `SELECT Id FROM ${SOBJECT} WHERE DeveloperName = ${soqlString(input.olds.developerName)}`,
        );
        const fallback = named[0] === undefined ? undefined : textField(named[0], "Id");
        if (fallback !== undefined && fallback !== input.output.id) {
          yield* remove(fallback);
        }
      }),
  }),
);
