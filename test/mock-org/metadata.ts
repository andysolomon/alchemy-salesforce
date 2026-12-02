/**
 * Metadata API stand-in: SOAP `readMetadata` / `listMetadata` and the
 * deploy zip (`POST /metadata/deployRequest`). Both share one component map,
 * so they live in this module instead of two that would have to reach into
 * each other.
 */
import { Buffer } from "node:buffer";
import type { IncomingMessage, ServerResponse } from "node:http";
import {
  metadataFieldsEqual,
  readMetadataZip,
  type MetadataField,
  type MetadataFields,
} from "../../src/salesforce/metadata.js";
import { escapeXml } from "../../src/salesforce/xml.js";
import type { OrgContext, RecordedRequest } from "./context.js";
import { apiError, readBody, readBuffer } from "./http.js";

export interface StoredComponent {
  type: string;
  fullName: string;
  fields: Record<string, MetadataField>;
}

export interface StoredClientApp {
  id: string;
  developerName: string;
  consumerId: string;
  consumerKey: string;
}

export interface MetadataState {
  readonly components: Map<string, StoredComponent>;
  readonly clientApps: Map<string, StoredClientApp>;
  readonly deployResults: Map<string, Record<string, unknown>>;
  rotateConsumerKeyOnDeploy: boolean;
}

export const createMetadataState = (): MetadataState => ({
  components: new Map(),
  clientApps: new Map(),
  deployResults: new Map(),
  rotateConsumerKeyOnDeploy: false,
});

const componentKey = (type: string, fullName: string): string => `${type}\0${fullName}`;

export const putComponent = (
  state: MetadataState,
  type: string,
  fullName: string,
  fields: Record<string, MetadataField>,
): void => {
  state.components.set(componentKey(type, fullName), { type, fullName, fields: structuredClone(fields) });
};

const developerNameOf = (file: { type: string; fullName: string; fields: MetadataFields }): string | undefined => {
  if (file.type === "ExternalClientApplication") {
    return file.fullName;
  }
  const linked = file.fields.externalClientApplication;
  return typeof linked === "string" ? linked : undefined;
};

const xmlFields = (fullName: string, fields: MetadataFields): string => {
  const parts = [`<fullName>${escapeXml(fullName)}</fullName>`];
  for (const [key, value] of Object.entries(fields)) {
    if (typeof value === "string") {
      parts.push(`<${key}>${escapeXml(value)}</${key}>`);
    } else if (typeof value === "boolean") {
      parts.push(`<${key}>${value ? "true" : "false"}</${key}>`);
    }
  }
  return parts.join("");
};

const applyMetadataDeploy = (
  ctx: OrgContext,
  files: ReadonlyArray<{ type: string; fullName: string; fields: MetadataFields }>,
  destructive: ReadonlyArray<{ type: string; fullName: string }>,
  checkOnly: boolean,
) => {
  const { metadata: state } = ctx;
  const components: Array<Record<string, unknown>> = [];
  for (const file of files) {
    const stored = state.components.get(componentKey(file.type, file.fullName));
    const changed = stored === undefined || !metadataFieldsEqual(stored.fields, file.fields);
    components.push({
      componentType: file.type,
      fullName: file.fullName,
      changed,
      created: stored === undefined,
      deleted: false,
      success: true,
      problem: null,
      problemType: null,
      fileName: file.fullName,
    });
    if (checkOnly) {
      continue;
    }
    const fields: Record<string, MetadataField> = { ...file.fields };
    delete fields.consumerSecret;
    if (file.type === "ExternalClientApplication" && typeof fields.orgScopedExternalApp !== "string") {
      fields.orgScopedExternalApp = `${ctx.orgId}:${file.fullName}`;
    }
    if (file.type === "ExternalClientApplication" && !state.clientApps.has(file.fullName)) {
      state.clientApps.set(file.fullName, {
        id: ctx.store.nextId("0xI"),
        developerName: file.fullName,
        consumerId: ctx.store.nextId("888"),
        consumerKey: "",
      });
    }
    if (file.type === "ExtlClntAppGlobalOauthSettings") {
      const name =
        typeof fields.externalClientApplication === "string"
          ? fields.externalClientApplication
          : file.fullName.replace(/_GlblOauth$/, "");
      let app = state.clientApps.get(name);
      if (app === undefined) {
        app = {
          id: ctx.store.nextId("0xI"),
          developerName: name,
          consumerId: ctx.store.nextId("888"),
          consumerKey: "",
        };
        state.clientApps.set(name, app);
      }
      const sentKey = typeof fields.consumerKey === "string" ? fields.consumerKey : undefined;
      const rotate = fields.shouldRotateConsumerKey === true || (app.consumerKey.length > 0 && sentKey === undefined);
      if (sentKey === undefined || rotate) {
        app.consumerKey = `3MVG9mock${app.consumerId}${ctx.store.nextId("k")}`;
      } else {
        app.consumerKey = sentKey;
      }
      fields.consumerKey = app.consumerKey;
      fields.shouldRotateConsumerKey = false;
      fields.shouldRotateConsumerSecret = false;
    }
    if (file.type === "ExtlClntAppOauthSettings") {
      const name =
        typeof fields.externalClientApplication === "string"
          ? fields.externalClientApplication
          : file.fullName.replace(/_Oauth$/, "");
      const app = state.clientApps.get(name);
      if (app !== undefined && typeof fields.oauthLink !== "string") {
        fields.oauthLink = `${ctx.orgId}:${app.consumerId}`;
      }
    }
    putComponent(state, file.type, file.fullName, fields);
  }
  for (const member of destructive) {
    const stored = state.components.get(componentKey(member.type, member.fullName));
    components.push({
      componentType: member.type,
      fullName: member.fullName,
      changed: stored !== undefined,
      created: false,
      deleted: stored !== undefined,
      success: true,
      problem: null,
      problemType: null,
      fileName: member.fullName,
    });
    if (!checkOnly && stored !== undefined) {
      state.components.delete(componentKey(member.type, member.fullName));
      if (member.type === "ExternalClientApplication") {
        state.clientApps.delete(member.fullName);
      }
    }
  }
  if (!checkOnly && state.rotateConsumerKeyOnDeploy) {
    const names = new Set<string>();
    for (const file of files) {
      const name = developerNameOf(file);
      if (name !== undefined) {
        names.add(name);
      }
    }
    for (const name of names) {
      const app = state.clientApps.get(name);
      const globalComponent = state.components.get(componentKey("ExtlClntAppGlobalOauthSettings", `${name}_GlblOauth`));
      if (app === undefined || globalComponent === undefined) {
        continue;
      }
      app.consumerKey = `${app.consumerKey}rotated`;
      globalComponent.fields = { ...globalComponent.fields, consumerKey: app.consumerKey };
    }
  }
  return components;
};

const record = (requests: RecordedRequest[], entry: RecordedRequest): void => {
  requests.push(entry);
};

/** SOAP metadata readMetadata and listMetadata. Returns true when the path matches. */
export const handleMetadataSoap = async (
  ctx: OrgContext,
  request: IncomingMessage,
  response: ServerResponse,
  pathname: string,
): Promise<boolean> => {
  if (!pathname.startsWith("/services/Soap/m/")) {
    return false;
  }
  const raw = await readBody(request);
  const session = raw.match(/<(?:[\w.-]+:)?sessionId>([^<]*)<\/(?:[\w.-]+:)?sessionId>/);
  if (session?.[1] !== ctx.token) {
    response.writeHead(500, { "content-type": "text/xml; charset=UTF-8" });
    response.end(
      `<soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/"><soapenv:Body><soapenv:Fault><faultcode>INVALID_SESSION_ID</faultcode><faultstring>Session expired or invalid</faultstring></soapenv:Fault></soapenv:Body></soapenv:Envelope>`,
    );
    return true;
  }
  const xmlValue = (tag: string): string[] =>
    [...raw.matchAll(new RegExp(`<(?:[\\w.-]+:)?${tag}>([^<]*)</(?:[\\w.-]+:)?${tag}>`, "g"))].flatMap((match) =>
      match[1] === undefined ? [] : [match[1]],
    );
  if (raw.includes("readMetadata")) {
    const type = xmlValue("type")[0] ?? "";
    const fullNames = xmlValue("fullNames");
    record(ctx.requests, { method: "POST", resource: "readMetadata", body: { type, fullNames }, path: pathname });
    const records = fullNames
      .map((fullName) => {
        const stored = ctx.metadata.components.get(componentKey(type, fullName));
        if (stored === undefined) {
          return `<records xsi:nil="true"/>`;
        }
        const fields = { ...stored.fields };
        delete fields.consumerSecret;
        return `<records>${xmlFields(stored.fullName, fields)}</records>`;
      })
      .join("");
    response.writeHead(200, { "content-type": "text/xml; charset=UTF-8" });
    response.end(
      `<soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"><soapenv:Body><readMetadataResponse><result>${records}</result></readMetadataResponse></soapenv:Body></soapenv:Envelope>`,
    );
    return true;
  }
  if (raw.includes("listMetadata")) {
    const type = xmlValue("type")[0] ?? "";
    record(ctx.requests, { method: "POST", resource: "listMetadata", body: { type }, path: pathname });
    const results = [...ctx.metadata.components.values()]
      .filter((component) => component.type === type)
      .map(
        (component) =>
          `<result><fullName>${escapeXml(component.fullName)}</fullName><type>${escapeXml(component.type)}</type><fileName>${escapeXml(component.fullName)}</fileName></result>`,
      )
      .join("");
    response.writeHead(200, { "content-type": "text/xml; charset=UTF-8" });
    response.end(
      `<soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/"><soapenv:Body><listMetadataResponse>${results}</listMetadataResponse></soapenv:Body></soapenv:Envelope>`,
    );
    return true;
  }
  response.writeHead(500, { "content-type": "text/xml; charset=UTF-8" });
  response.end(
    `<soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/"><soapenv:Body><soapenv:Fault><faultcode>UNKNOWN</faultcode><faultstring>Unsupported metadata operation</faultstring></soapenv:Fault></soapenv:Body></soapenv:Envelope>`,
  );
  return true;
};

/** REST metadata deployRequest. Returns true when the path matches. */
export const handleMetadataDeploy = async (
  ctx: OrgContext,
  request: IncomingMessage,
  response: ServerResponse,
  url: URL,
): Promise<boolean> => {
  const deployRoute = url.pathname.match(/^\/services\/data\/v[\d.]+\/metadata\/deployRequest(?:\/([^/]+))?$/);
  if (deployRoute === null) {
    return false;
  }
  const deployId = deployRoute[1];
  if (request.method === "GET" && deployId !== undefined) {
    const stored = ctx.metadata.deployResults.get(deployId);
    if (stored === undefined) {
      const error = apiError(404, "NOT_FOUND", "Deploy request was not found");
      response.writeHead(error.status, { "content-type": "application/json" });
      response.end(JSON.stringify(error.body));
      return true;
    }
    record(ctx.requests, {
      method: "GET",
      resource: "deployRequest",
      id: deployId,
      path: `${url.pathname}${url.search}`,
    });
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify(stored));
    return true;
  }
  if (request.method === "POST" && deployId === undefined) {
    const raw = await readBuffer(request);
    const contentType = request.headers["content-type"] ?? "";
    const boundaryMatch = /boundary=(?:"([^"]+)"|([^;]+))/.exec(contentType);
    const boundary = (boundaryMatch?.[1] ?? boundaryMatch?.[2])?.trim();
    if (boundary === undefined) {
      const error = apiError(400, "INVALID_INPUT", "Metadata deploy requires multipart/form-data");
      response.writeHead(error.status, { "content-type": "application/json" });
      response.end(JSON.stringify(error.body));
      return true;
    }
    const marker = Buffer.from(`--${boundary}`);
    const parts: Buffer[] = [];
    let offset = raw.indexOf(marker);
    while (offset >= 0) {
      const next = raw.indexOf(marker, offset + marker.length);
      if (next < 0) {
        break;
      }
      parts.push(raw.subarray(offset + marker.length, next));
      offset = next;
    }
    let checkOnly = false;
    let archive: Buffer | undefined;
    for (const part of parts) {
      const separator = part.indexOf(Buffer.from("\r\n\r\n"));
      if (separator < 0) {
        continue;
      }
      const headers = part.subarray(0, separator).toString("utf8");
      let body = part.subarray(separator + 4);
      if (body.length >= 2 && body[body.length - 2] === 13 && body[body.length - 1] === 10) {
        body = body.subarray(0, body.length - 2);
      }
      if (headers.includes(`name="json"`)) {
        const parsed = JSON.parse(body.toString("utf8")) as { deployOptions?: { checkOnly?: boolean } };
        checkOnly = parsed.deployOptions?.checkOnly === true;
      } else if (headers.includes(`name="file"`)) {
        archive = body;
      }
    }
    if (archive === undefined) {
      const error = apiError(400, "INVALID_INPUT", "Metadata deploy is missing the zip");
      response.writeHead(error.status, { "content-type": "application/json" });
      response.end(JSON.stringify(error.body));
      return true;
    }
    let unpacked: ReturnType<typeof readMetadataZip>;
    try {
      unpacked = readMetadataZip(archive);
    } catch {
      const error = apiError(400, "INVALID_INPUT", "Metadata zip could not be read");
      response.writeHead(error.status, { "content-type": "application/json" });
      response.end(JSON.stringify(error.body));
      return true;
    }
    const components = applyMetadataDeploy(ctx, unpacked.files, unpacked.destructive, checkOnly);
    const id = ctx.store.nextId("0Af");
    const result = {
      id,
      deployResult: {
        id,
        done: true,
        success: true,
        status: "Succeeded",
        checkOnly,
        details: { componentSuccesses: components, componentFailures: [] },
      },
    };
    ctx.metadata.deployResults.set(id, result);
    record(ctx.requests, {
      method: "POST",
      resource: "deployRequest",
      id,
      path: url.pathname,
      body: { checkOnly, files: unpacked.files, destructive: unpacked.destructive },
    });
    response.writeHead(201, { "content-type": "application/json" });
    response.end(
      JSON.stringify({
        id,
        deployResult: { id, done: false, success: false, status: "Pending", checkOnly },
      }),
    );
    return true;
  }
  return false;
};

export interface ExternalClientAppSeed {
  readonly developerName: string;
  readonly label?: string;
  readonly contactEmail?: string;
  readonly description?: string | null;
  readonly scopes?: string;
  readonly callbackUrl?: string;
  readonly certificate?: string | null;
  readonly pkceRequired?: boolean;
  readonly clientCredentials?: boolean;
  readonly runAsUsername?: string;
  readonly permittedUsers?: "AllSelfAuthorized" | "AdminApprovedPreAuthorized";
  readonly permissionSets?: string;
  readonly ipRelaxation?: string;
  readonly enabled?: boolean;
  readonly policyFullName?: string;
}

/** Seed an external client app the way a metadata deploy would leave it. */
export const seedExternalClientApp = (
  ctx: OrgContext,
  fields: ExternalClientAppSeed,
): { readonly id: string; readonly consumerId: string; readonly consumerKey: string } => {
  const developerName = fields.developerName;
  const id = ctx.store.nextId("0xI");
  const consumerId = ctx.store.nextId("888");
  const consumerKey = `3MVG9mock${consumerId}`;
  const label = fields.label ?? developerName;
  const contactEmail = fields.contactEmail ?? "admin@example.com";
  const policyFullName = fields.policyFullName ?? `${developerName}_defaultPolicy`;
  ctx.metadata.clientApps.set(developerName, { id, developerName, consumerId, consumerKey });
  const application: Record<string, MetadataField> = {
    contactEmail,
    distributionState: "Local",
    label,
    orgScopedExternalApp: `${ctx.orgId}:${developerName}`,
  };
  if (fields.description !== undefined && fields.description !== null && fields.description.length > 0) {
    application.description = fields.description;
  }
  putComponent(ctx.metadata, "ExternalClientApplication", developerName, application);
  putComponent(ctx.metadata, "ExtlClntAppOauthSettings", `${developerName}_Oauth`, {
    commaSeparatedOauthScopes: fields.scopes ?? "Api, RefreshToken",
    externalClientApplication: developerName,
    label: `${label} OAuth`,
    oauthLink: `${ctx.orgId}:${consumerId}`,
  });
  const globalFields: Record<string, MetadataField> = {
    callbackUrl: fields.callbackUrl ?? "https://example.com/callback",
    consumerKey,
    externalClientApplication: developerName,
    isClientCredentialsFlowEnabled: fields.clientCredentials === true,
    isEnforceRefreshTokenTTL: false,
    isPkceRequired: fields.pkceRequired ?? true,
    isRefreshTokenRotationEnabled: false,
    label,
    shouldRotateConsumerKey: false,
    shouldRotateConsumerSecret: false,
  };
  if (fields.certificate !== undefined && fields.certificate !== null && fields.certificate.length > 0) {
    globalFields.certificate = fields.certificate;
  }
  putComponent(ctx.metadata, "ExtlClntAppGlobalOauthSettings", `${developerName}_GlblOauth`, globalFields);
  const policyFields: Record<string, MetadataField> = {
    externalClientApplication: developerName,
    ipRelaxationPolicyType: fields.ipRelaxation ?? "Enforce",
    isClientCredentialsFlowEnabled: fields.clientCredentials === true,
    label: `${label} OAuth Policy`,
    permittedUsersPolicyType: fields.permittedUsers ?? "AllSelfAuthorized",
  };
  if (fields.runAsUsername !== undefined) {
    policyFields.clientCredentialsFlowUser = fields.runAsUsername;
  }
  if (fields.permissionSets !== undefined && fields.permissionSets.length > 0) {
    policyFields.commaSeparatedPermissionSet = fields.permissionSets;
  }
  putComponent(ctx.metadata, "ExtlClntAppOauthConfigurablePolicies", `${developerName}_OauthPlcy`, policyFields);
  putComponent(ctx.metadata, "ExtlClntAppConfigurablePolicies", policyFullName, {
    externalClientApplication: developerName,
    isEnabled: fields.enabled ?? true,
    isOauthPluginEnabled: true,
    label: `${label} Policy`,
  });
  return { id, consumerId, consumerKey };
};

export const describeExternalClientApp = (ctx: OrgContext, developerName: string) => {
  const app = ctx.metadata.clientApps.get(developerName);
  if (app === undefined) {
    return undefined;
  }
  const parts = [...ctx.metadata.components.values()].filter((part) => {
    if (part.type === "ExternalClientApplication") {
      return part.fullName === developerName;
    }
    return part.fields.externalClientApplication === developerName;
  });
  return {
    id: app.id,
    consumerId: app.consumerId,
    consumerKey: app.consumerKey,
    policyFullName: parts.find((part) => part.type === "ExtlClntAppConfigurablePolicies")?.fullName,
    parts: parts.map((part) => ({ type: part.type, fullName: part.fullName, fields: part.fields })),
  };
};

export const resetMetadata = (state: MetadataState): void => {
  state.components.clear();
  state.clientApps.clear();
  state.deployResults.clear();
  state.rotateConsumerKeyOnDeploy = false;
};
