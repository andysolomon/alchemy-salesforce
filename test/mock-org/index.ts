import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { CONSUMER_SECRET_PLACEHOLDER } from "../../src/salesforce/authProviderSecrets.js";
import type { MetadataFields } from "../../src/salesforce/metadata.js";
import { isAuthorized, unauthorized, userInfo } from "./auth.js";
import { handleCollections, handleComposite, handleGraph } from "./composite.js";
import { handleConnect, parseCredentialBody, resetConnect, createConnectState } from "./connect-credentials.js";
import type { OrgContext, RecordedRequest } from "./context.js";
import { Faults, type FailNext } from "./faults.js";
import { apiError, readBody, send, writeResult } from "./http.js";
import {
  createMetadataState,
  describeExternalClientApp,
  handleMetadataDeploy,
  handleMetadataSoap,
  resetMetadata,
  seedExternalClientApp,
  type ExternalClientAppSeed,
} from "./metadata.js";
import { runQuery, writePage } from "./query.js";
import { handleSObject } from "./rest-sobjects.js";
import { handlerMap } from "./sobjects/index.js";
import { RecordStore, type SfRecord } from "./store.js";

export type { FailNext } from "./faults.js";
export type { RecordedRequest } from "./context.js";

const DEFAULT_TOKEN = "test-token";

export interface MockOrgOptions {
  readonly token?: string;
  readonly orgId?: string;
  readonly username?: string;
}

export interface MockOrg {
  seedOrganization: { Id: string; IsSandbox: boolean; TrialExpirationDate: string | null };
  seedRecords: Map<string, Record<string, unknown>>;
  readonly url: string;
  readonly requests: RecordedRequest[];
  reset(): void;
  close(): Promise<void>;
  setPageSize(size: number): void;
  /**
   * Fail the next matching request with a Salesforce-shaped error.
   * `times` defaults to 1. Replaces one-off reject toggles.
   */
  failNext(spec: FailNext): void;
  /** Generic row helpers. `id` is generated from the handler's key prefix when omitted. */
  seed(sobject: string, fields: SfRecord, id?: string): string;
  edit(sobject: string, id: string, fields: SfRecord): void;
  list(sobject: string): readonly SfRecord[];
  remove(sobject: string, id?: string): void;
  get(sobject: string, id: string): SfRecord | undefined;
  seedUser(username: string, id?: string): string;
  seedPermissionSet(
    name: string,
    options?: { readonly namespace?: string | null; readonly id?: string; readonly ownedByProfile?: boolean },
  ): string;
  permissionSetId(name: string): string | undefined;
  seedTrustedSite(fields: { readonly DeveloperName: string; readonly EndpointUrl?: string; readonly IsActive?: boolean }): string;
  seedAssignment(assigneeId: string, permissionSetId: string): string;
  seedRemoteSite(fields: {
    readonly SiteName: string;
    readonly EndpointUrl?: string;
    readonly IsActive?: boolean;
    readonly DisableProtocolSecurity?: boolean;
  }): string;
  seedPermissionSetGroup(
    developerName: string,
    options?: { readonly namespace?: string | null; readonly status?: string },
  ): string;
  seedGroupAssignment(assigneeId: string, permissionSetGroupId: string): string;
  seedCorsOrigin(fields: { readonly DeveloperName: string; readonly UrlPattern?: string }): string;
  seedApexClass(name: string, id?: string): string;
  seedAuthProvider(fields: {
    readonly developerName: string;
    readonly friendlyName?: string;
    readonly providerType?: string;
    readonly consumerKey?: string | null;
    readonly consumerSecret?: string | null;
    readonly ecKey?: string | null;
    readonly authorizeUrl?: string;
    readonly tokenUrl?: string;
    readonly userInfoUrl?: string;
    readonly defaultScopes?: string;
    readonly includeOrgId?: boolean;
    readonly pkceEnabled?: boolean;
    readonly sendClientCredentialsInHeader?: boolean;
    readonly executionUserId?: string;
    readonly registrationHandlerId?: string;
    readonly pluginId?: string;
  }): string;
  authProviders(): ReadonlyArray<{
    readonly id: string;
    readonly developerName: string;
    readonly friendlyName: string;
    readonly providerType: string;
    readonly consumerKey: string | null;
    readonly consumerSecret: string | null;
    readonly ecKey: string | null;
    readonly includeOrgId: boolean;
  }>;
  /** How retrieve presents ConsumerSecret. Default is the metadata placeholder. */
  setAuthProviderSecretReadback(mode: "placeholder" | "plaintext" | "omit" | "mask"): void;
  /**
   * POST error includes the submitted consumer secret so redaction can be tested.
   * Implemented as an installed fault so it shares the failNext path.
   */
  setEchoAuthProviderSecret(echo: boolean): void;
  editAuthProvider(id: string, fields: { readonly friendlyName?: string }): void;
  editCorsOrigin(id: string, fields: SfRecord): void;
  corsOrigins(): readonly SfRecord[];
  seedIframeUrl(fields: { readonly Url: string; readonly Context?: string }): string;
  editIframeUrl(id: string, fields: SfRecord): void;
  iframeUrls(): readonly SfRecord[];
  seedRedirectUrl(fields: { readonly DeveloperName: string; readonly Url?: string; readonly MasterLabel?: string }): string;
  editRedirectUrl(id: string, fields: SfRecord): void;
  redirectUrls(): readonly SfRecord[];
  seedPermissionSetLicense(developerName: string, options?: { readonly status?: string; readonly id?: string }): string;
  seedLicenseAssignment(assigneeId: string, permissionSetLicenseId: string): string;
  deleteLicenseAssignment(id: string): void;
  licenseAssignments(): readonly SfRecord[];
  /** Dev Hub record for a scratch org. `orgId` may be 15 or 18 characters. */
  seedActiveScratchOrg(fields: { readonly orgId: string; readonly username: string; readonly status?: string }): string;
  activeScratchOrgs(): readonly SfRecord[];
  removeTrustedSites(): void;
  sites(): readonly SfRecord[];
  assignments(): readonly SfRecord[];
  remoteSites(): readonly SfRecord[];
  seedExternalCredential(fields: {
    readonly developerName: string;
    readonly masterLabel?: string;
    readonly authenticationProtocol?: string;
    readonly authenticationProtocolVariant?: string;
    readonly calloutUrl?: string;
    readonly principalName?: string;
  }): { readonly id: string; readonly principalId: string };
  seedNamedCredential(fields: {
    readonly developerName: string;
    readonly calloutUrl?: string;
    readonly externalCredential: string;
    readonly masterLabel?: string;
  }): string;
  seedCredential(fields: {
    readonly externalCredential: string;
    readonly principalName: string;
    readonly principalType?: string;
    readonly credentials: Readonly<Record<string, { readonly value: string; readonly encrypted: boolean }>>;
  }): void;
  seedSetupEntityAccess(parentId: string, setupEntityId: string): string;
  /** POST/PUT error includes an encrypted credential value. Installed on the shared fault list. */
  setEchoCredentialFailure(echo: boolean): void;
  /**
   * GET /credential reports a configured credential that is not stored, and
   * PUT returns Salesforce's "use POST" error. Exercises the update fallback.
   */
  setRejectUnstoredCredentialPut(reject: boolean): void;
  externalCredentials(): ReadonlyArray<{ readonly developerName: string; readonly id: string }>;
  namedCredentials(): ReadonlyArray<{ readonly developerName: string; readonly calloutUrl: string }>;
  credentialKeys(): ReadonlyArray<{ readonly externalCredential: string; readonly keys: ReadonlyArray<string> }>;
  setupEntityAccess(): readonly SfRecord[];
  removeExternalCredential(developerName: string): void;
  removeNamedCredential(developerName: string): void;
  removeCredentials(): void;
  removeSetupEntityAccess(): void;
  seedProfile(name: string, id?: string): string;
  seedExternalClientApp(fields: ExternalClientAppSeed): {
    readonly id: string;
    readonly consumerId: string;
    readonly consumerKey: string;
  };
  externalClientApp(developerName: string):
    | {
        readonly id: string;
        readonly consumerId: string;
        readonly consumerKey: string;
        readonly policyFullName: string | undefined;
        readonly parts: ReadonlyArray<{ readonly type: string; readonly fullName: string; readonly fields: MetadataFields }>;
      }
    | undefined;
  setRotateConsumerKeyOnDeploy(rotate: boolean): void;
}

const asString = (value: unknown): string | null => (typeof value === "string" ? value : null);

/**
 * In-process Salesforce org.
 *
 * `test/fake-sf.ts` is a different stand-in: it replaces the `sf` CLI
 * (`org display`, scratch create/delete, jwt login, project deploy). This
 * server replaces the HTTP APIs those commands and the providers call.
 * They stay separate because one speaks argv and the other speaks REST.
 */
export const startMockOrg = async (options: MockOrgOptions = {}): Promise<MockOrg> => {
  const token = options.token ?? DEFAULT_TOKEN;
  const orgId = options.orgId ?? "00DMOCK000000001";
  const username = options.username ?? "user@example.com";
  const seedOrganization = { Id: orgId, IsSandbox: true, TrialExpirationDate: "2028-01-01" as string | null };
  const seedRecords = new Map<string, SfRecord>();
  let seedCounter = 0;
  const store = new RecordStore();
  const faults = new Faults();
  const ctx: OrgContext = {
    requests: [],
    store,
    faults,
    token,
    orgId,
    username,
    seedOrganization,
    seedRecords,
    nextSeedId: () => String(++seedCounter).padStart(15, "0"),
    pageSize: 200,
    pages: new Map(),
    metadata: createMetadataState(),
    connect: createConnectState(),
    auth: { secrets: new Map(), readback: "placeholder", echoSecret: false },
    handlers: handlerMap(),
  };

  faults.install({
    match: (request) => request.method === "POST" && request.sobject === "AuthProvider" && ctx.auth.echoSecret,
    respond: (request) => {
      const body = request.body;
      if (body === null || typeof body !== "object" || Array.isArray(body)) {
        return undefined;
      }
      const submitted = (body as SfRecord).ConsumerSecret;
      if (typeof submitted !== "string" || submitted === CONSUMER_SECRET_PLACEHOLDER || /^\*+$/.test(submitted)) {
        return undefined;
      }
      return apiError(400, "FIELD_INTEGRITY_EXCEPTION", `rejected consumer secret ${submitted}`);
    },
  });
  faults.install({
    match: (request) =>
      (request.method === "POST" || request.method === "PUT") &&
      request.resource === "credential" &&
      ctx.connect.echoCredentialFailure,
    respond: (request) => {
      const body = request.body;
      const parsed = parseCredentialBody(
        body !== null && typeof body === "object" && !Array.isArray(body) ? (body as SfRecord) : undefined,
      );
      if (parsed === undefined) {
        return undefined;
      }
      const echoed = Object.values(parsed.credentials).find((spec) => spec.encrypted)?.value ?? "";
      return apiError(400, "FIELD_INTEGRITY_EXCEPTION", `rejected credential ${echoed}`);
    },
  });

  const reset = (): void => {
    seedRecords.clear();
    Object.assign(seedOrganization, { Id: orgId, IsSandbox: true, TrialExpirationDate: "2028-01-01" });
    store.reset();
    ctx.auth.secrets.clear();
    ctx.auth.readback = "placeholder";
    ctx.auth.echoSecret = false;
    resetConnect(ctx.connect);
    resetMetadata(ctx.metadata);
    ctx.requests.length = 0;
    ctx.pages.clear();
    ctx.pageSize = 200;
    faults.reset();
  };

  const requireHandler = (sobject: string) => {
    const handler = ctx.handlers.get(sobject);
    if (handler === undefined) {
      throw new Error(`Mock org has no sObject ${sobject}. Add a handler under test/mock-org/sobjects/.`);
    }
    return handler;
  };

  const server = createServer((request, response) => {
    void dispatch(ctx, request, response);
  });

  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address() as AddressInfo;

  return {
    url: `http://127.0.0.1:${address.port}`,
    requests: ctx.requests,
    seedRecords,
    seedOrganization,
    reset,
    close: () =>
      new Promise((resolve, reject) => {
        server.close((error) => (error === undefined ? resolve() : reject(error)));
      }),
    setPageSize: (size) => {
      ctx.pageSize = size;
    },
    failNext: (spec) => faults.failNext(spec),
    seed: (sobject, fields, id) => store.seed(sobject, id ?? store.nextId(requireHandler(sobject).idPrefix), fields),
    edit: (sobject, id, fields) => store.edit(sobject, id, fields),
    list: (sobject) => store.list(sobject),
    remove: (sobject, id) => {
      store.remove(sobject, id);
    },
    get: (sobject, id) => store.get(sobject, id),
    seedUser: (name, id) => store.seed("User", id ?? store.nextId("005"), { Username: name }),
    seedPermissionSet: (name, spec) =>
      store.seed("PermissionSet", spec?.id ?? store.nextId("0PS"), {
        Name: name,
        NamespacePrefix: spec?.namespace ?? null,
        IsOwnedByProfile: spec?.ownedByProfile ?? false,
      }),
    permissionSetId: (name) => store.list("PermissionSet").find((row) => row.Name === name)?.Id as string | undefined,
    seedTrustedSite: (fields) =>
      store.seed("CspTrustedSite", store.nextId("0CS"), {
        DeveloperName: fields.DeveloperName,
        MasterLabel: fields.DeveloperName,
        EndpointUrl: fields.EndpointUrl ?? "https://seed.example",
        IsActive: fields.IsActive ?? true,
        Context: "All",
        Description: null,
        IsApplicableToConnectSrc: true,
        IsApplicableToFontSrc: false,
        IsApplicableToFrameSrc: false,
        IsApplicableToImgSrc: false,
        IsApplicableToMediaSrc: false,
        IsApplicableToStyleSrc: false,
      }),
    seedAssignment: (assigneeId, permissionSetId) =>
      store.seed("PermissionSetAssignment", store.nextId("0Pa"), {
        AssigneeId: assigneeId,
        PermissionSetId: permissionSetId,
        PermissionSetGroupId: null,
      }),
    seedPermissionSetGroup: (developerName, spec) =>
      store.seed("PermissionSetGroup", store.nextId("0PG"), {
        DeveloperName: developerName,
        NamespacePrefix: spec?.namespace ?? null,
        Status: spec?.status ?? "Updated",
      }),
    seedGroupAssignment: (assigneeId, permissionSetGroupId) =>
      store.seed("PermissionSetAssignment", store.nextId("0Pa"), {
        AssigneeId: assigneeId,
        PermissionSetId: `0PSG${permissionSetGroupId.slice(4)}`,
        PermissionSetGroupId: permissionSetGroupId,
      }),
    seedCorsOrigin: (fields) =>
      store.seed("CorsWhitelistEntry", store.nextId("0vy"), {
        DeveloperName: fields.DeveloperName,
        MasterLabel: fields.DeveloperName,
        UrlPattern: fields.UrlPattern ?? "https://seed.example",
      }),
    editCorsOrigin: (id, fields) => store.edit("CorsWhitelistEntry", id, fields),
    corsOrigins: () => store.list("CorsWhitelistEntry"),
    seedApexClass: (name, id) => store.seed("ApexClass", id ?? store.nextId("01p"), { Name: name }),
    seedAuthProvider: (fields) => {
      const id = store.nextId("0SO");
      store.seed("AuthProvider", id, {
        DeveloperName: fields.developerName,
        FriendlyName: fields.friendlyName ?? fields.developerName,
        ProviderType: fields.providerType ?? "OpenIdConnect",
        ConsumerKey: fields.consumerKey ?? null,
        EcKey: fields.ecKey ?? null,
        AuthorizeUrl: fields.authorizeUrl ?? null,
        TokenUrl: fields.tokenUrl ?? null,
        UserInfoUrl: fields.userInfoUrl ?? null,
        DefaultScopes: fields.defaultScopes ?? null,
        ErrorUrl: null,
        IconUrl: null,
        IdTokenIssuer: null,
        LogoutUrl: null,
        AppleTeam: null,
        CustomMetadataTypeRecord: null,
        ExecutionUserId: fields.executionUserId ?? null,
        RegistrationHandlerId: fields.registrationHandlerId ?? null,
        PluginId: fields.pluginId ?? null,
        OptionsIncludeOrgIdInId: fields.includeOrgId ?? false,
        OptionsIsPkceEnabled: fields.pkceEnabled ?? false,
        OptionsSendAccessTokenInHeader: false,
        OptionsSendClientCredentialsInHeader: fields.sendClientCredentialsInHeader ?? false,
        OptionsSendSecretInApis: true,
      });
      ctx.auth.secrets.set(id, fields.consumerSecret ?? null);
      return id;
    },
    authProviders: () =>
      store.list("AuthProvider").map((provider) => ({
        id: String(provider.Id),
        developerName: String(provider.DeveloperName),
        friendlyName: String(provider.FriendlyName),
        providerType: String(provider.ProviderType),
        consumerKey: asString(provider.ConsumerKey),
        consumerSecret: ctx.auth.secrets.get(String(provider.Id)) ?? null,
        ecKey: asString(provider.EcKey),
        includeOrgId: provider.OptionsIncludeOrgIdInId === true,
      })),
    setAuthProviderSecretReadback: (mode) => {
      ctx.auth.readback = mode;
    },
    setEchoAuthProviderSecret: (echo) => {
      ctx.auth.echoSecret = echo;
    },
    editAuthProvider: (id, fields) => {
      const provider = store.get("AuthProvider", id);
      if (provider === undefined) {
        throw new Error(`No auth provider ${id}`);
      }
      if (fields.friendlyName !== undefined) {
        provider.FriendlyName = fields.friendlyName;
      }
    },
    seedIframeUrl: (fields) =>
      store.seed("IframeWhiteListUrl", store.nextId("6TS"), { Url: fields.Url, Context: fields.Context ?? "Surveys" }),
    editIframeUrl: (id, fields) => store.edit("IframeWhiteListUrl", id, fields),
    iframeUrls: () => store.list("IframeWhiteListUrl"),
    seedRedirectUrl: (fields) =>
      store.seed("RedirectWhitelistUrl", store.nextId("9V6"), {
        DeveloperName: fields.DeveloperName,
        MasterLabel: fields.MasterLabel ?? fields.DeveloperName,
        Url: fields.Url ?? "https://seed.example",
      }),
    editRedirectUrl: (id, fields) => store.edit("RedirectWhitelistUrl", id, fields),
    redirectUrls: () => store.list("RedirectWhitelistUrl"),
    seedPermissionSetLicense: (developerName, spec) =>
      store.seed("PermissionSetLicense", spec?.id ?? store.nextId("0PL"), {
        DeveloperName: developerName,
        Status: spec?.status ?? "Active",
      }),
    seedLicenseAssignment: (assigneeId, permissionSetLicenseId) =>
      store.seed("PermissionSetLicenseAssign", store.nextId("2LA"), {
        AssigneeId: assigneeId,
        PermissionSetLicenseId: permissionSetLicenseId,
      }),
    deleteLicenseAssignment: (id) => {
      store.remove("PermissionSetLicenseAssign", id);
    },
    licenseAssignments: () => store.list("PermissionSetLicenseAssign"),
    seedActiveScratchOrg: (fields) =>
      store.seed("ActiveScratchOrg", store.nextId("2SR"), {
        ScratchOrg: fields.orgId.slice(0, 15),
        SignupUsername: fields.username,
        Status: fields.status ?? "Active",
        ExpirationDate: "2026-12-01",
      }),
    activeScratchOrgs: () => store.list("ActiveScratchOrg"),
    seedRemoteSite: (fields) =>
      store.seed("RemoteProxy", store.nextId("0rp"), {
        SiteName: fields.SiteName,
        EndpointUrl: fields.EndpointUrl ?? "https://seed.example",
        IsActive: fields.IsActive ?? true,
        ProtocolMismatch: fields.DisableProtocolSecurity ?? false,
        Description: null,
      }),
    removeTrustedSites: () => {
      store.remove("CspTrustedSite");
    },
    sites: () => store.list("CspTrustedSite"),
    assignments: () => store.list("PermissionSetAssignment"),
    remoteSites: () => store.list("RemoteProxy"),
    seedExternalCredential: (fields) => {
      const id = store.nextId("0pt");
      const principalId = store.nextId("0pu");
      const principalName = fields.principalName ?? "PartnerPrincipal";
      const calloutUrl = fields.calloutUrl ?? "https://target.example.my.salesforce.com";
      ctx.connect.externalCredentials.set(id, {
        id,
        developerName: fields.developerName,
        masterLabel: fields.masterLabel ?? fields.developerName,
        authenticationProtocol: fields.authenticationProtocol ?? "OAuth",
        authenticationProtocolVariant: fields.authenticationProtocolVariant ?? "ClientCredentialsClientSecretBasic",
        parameters: [
          {
            parameterName: "AuthProviderUrl",
            parameterType: "AuthProviderUrl",
            parameterValue: `${calloutUrl}/services/oauth2/token`,
          },
        ],
        principals: [
          { id: principalId, principalName, principalType: "NamedPrincipal", sequenceNumber: 1, parameters: [] },
        ],
        customHeaders: [],
      });
      return { id, principalId };
    },
    seedNamedCredential: (fields) => {
      const id = store.nextId("0XA");
      ctx.connect.namedCredentials.set(id, {
        id,
        developerName: fields.developerName,
        masterLabel: fields.masterLabel ?? fields.developerName,
        type: "SecuredEndpoint",
        calloutUrl: fields.calloutUrl ?? "https://target.example.my.salesforce.com",
        externalCredential: fields.externalCredential,
        description: null,
        allowMergeFieldsInBody: false,
        allowMergeFieldsInHeader: true,
        generateAuthorizationHeader: true,
        customHeaders: [],
      });
      return id;
    },
    seedCredential: (fields) => {
      const principalType = fields.principalType ?? "NamedPrincipal";
      ctx.connect.credentialSecrets.set(`${fields.externalCredential}\0${fields.principalName}\0${principalType}`, {
        externalCredential: fields.externalCredential,
        principalName: fields.principalName,
        principalType,
        credentials: Object.fromEntries(
          Object.entries(fields.credentials).map(([key, spec]) => [key, { value: spec.value, encrypted: spec.encrypted }]),
        ),
      });
    },
    seedSetupEntityAccess: (parentId, setupEntityId) =>
      store.seed("SetupEntityAccess", store.nextId("0J0"), { ParentId: parentId, SetupEntityId: setupEntityId }),
    setEchoCredentialFailure: (echo) => {
      ctx.connect.echoCredentialFailure = echo;
    },
    setRejectUnstoredCredentialPut: (reject) => {
      ctx.connect.rejectUnstoredCredentialPut = reject;
    },
    externalCredentials: () =>
      [...ctx.connect.externalCredentials.values()].map((credential) => ({
        developerName: credential.developerName,
        id: credential.id,
      })),
    namedCredentials: () =>
      [...ctx.connect.namedCredentials.values()].map((credential) => ({
        developerName: credential.developerName,
        calloutUrl: credential.calloutUrl,
      })),
    credentialKeys: () =>
      [...ctx.connect.credentialSecrets.values()].map((secret) => ({
        externalCredential: secret.externalCredential,
        keys: Object.keys(secret.credentials).sort(),
      })),
    setupEntityAccess: () => store.list("SetupEntityAccess"),
    removeExternalCredential: (developerName) => {
      for (const [id, credential] of ctx.connect.externalCredentials) {
        if (credential.developerName === developerName) {
          ctx.connect.externalCredentials.delete(id);
        }
      }
    },
    removeNamedCredential: (developerName) => {
      for (const [id, credential] of ctx.connect.namedCredentials) {
        if (credential.developerName === developerName) {
          ctx.connect.namedCredentials.delete(id);
        }
      }
    },
    removeCredentials: () => {
      ctx.connect.credentialSecrets.clear();
    },
    removeSetupEntityAccess: () => {
      store.remove("SetupEntityAccess");
    },
    seedProfile: (name, id) => store.seed("Profile", id ?? store.nextId("00e"), { Name: name }),
    seedExternalClientApp: (fields) => seedExternalClientApp(ctx, fields),
    externalClientApp: (developerName) => describeExternalClientApp(ctx, developerName),
    setRotateConsumerKeyOnDeploy: (rotate) => {
      ctx.metadata.rotateConsumerKeyOnDeploy = rotate;
    },
  };
};

const dispatch = async (ctx: OrgContext, request: IncomingMessage, response: ServerResponse): Promise<void> => {
  try {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    if (await handleMetadataSoap(ctx, request, response, url.pathname)) {
      return;
    }
    if (!isAuthorized(request.headers.authorization, ctx.token)) {
      writeResult(response, unauthorized());
      return;
    }
    if (request.method === "GET" && url.pathname === "/services/oauth2/userinfo") {
      send(response, 200, userInfo(ctx.orgId, ctx.username));
      return;
    }
    if (/\/composite\/graph\/?$/.test(url.pathname)) {
      writeResult(response, handleGraph(ctx, JSON.parse(await readBody(request))));
      return;
    }
    if (/\/composite\/sobjects\/?$/.test(url.pathname)) {
      const result = handleCollections(ctx, request.method ?? "GET", url, await readBody(request));
      writeResult(response, result ?? apiError(404, "NOT_FOUND", `No route ${url.pathname}`));
      return;
    }
    if (/\/composite\/?$/.test(url.pathname)) {
      const result = handleComposite(ctx, url, await readBody(request));
      writeResult(response, result ?? apiError(404, "NOT_FOUND", `No route ${url.pathname}`));
      return;
    }
    if (await handleMetadataDeploy(ctx, request, response, url)) {
      return;
    }
    const locator = url.pathname.match(/\/query\/([^/]+)$/);
    if (request.method === "GET" && locator?.[1] !== undefined) {
      const rows = ctx.pages.get(locator[1]);
      if (rows === undefined) {
        writeResult(response, apiError(404, "NOT_FOUND", "Query locator not found"));
        return;
      }
      ctx.pages.delete(locator[1]);
      send(response, 200, writePage(ctx, rows));
      return;
    }
    if (request.method === "GET" && url.pathname.endsWith("/query")) {
      const soql = url.searchParams.get("q");
      if (soql === null) {
        writeResult(response, apiError(400, "MALFORMED_QUERY", "Missing q"));
        return;
      }
      ctx.requests.push({ method: "GET", resource: "query", soql, path: `${url.pathname}${url.search}` });
      const fault = ctx.faults.take({ method: "GET", resource: "query" });
      if (fault !== undefined) {
        writeResult(response, fault);
        return;
      }
      writeResult(response, runQuery(ctx, soql));
      return;
    }
    if (url.pathname.includes("/named-credentials/")) {
      const raw = await readBody(request);
      const body = raw.length === 0 ? undefined : (JSON.parse(raw) as SfRecord);
      const result = handleConnect(ctx, request.method ?? "GET", url, body);
      if (result !== undefined) {
        writeResult(response, result);
        return;
      }
    }
    const sobject = url.pathname.match(/\/sobjects\/(\w+)(?:\/([A-Za-z0-9]+))?$/);
    if (sobject?.[1] === undefined) {
      writeResult(response, apiError(404, "NOT_FOUND", `No route ${url.pathname}`));
      return;
    }
    const raw = await readBody(request);
    const body = raw.length === 0 ? undefined : (JSON.parse(raw) as SfRecord);
    const id = sobject[2];
    ctx.requests.push({
      method: request.method ?? "GET",
      resource: sobject[1],
      ...(id === undefined ? {} : { id }),
      ...(body === undefined ? {} : { body }),
    });
    writeResult(
      response,
      handleSObject(ctx, request.method ?? "GET", sobject[1], id, body, url.pathname.includes("/tooling/")),
    );
  } catch (cause) {
    writeResult(
      response,
      apiError(500, "UNKNOWN_EXCEPTION", cause instanceof Error ? cause.message : String(cause)),
    );
  }
};

export const TEST_TOKEN = DEFAULT_TOKEN;
