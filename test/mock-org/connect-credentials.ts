import type { OrgContext } from "./context.js";
import type { ApiResult } from "./http.js";
import { apiError } from "./http.js";

export interface StoredParameter {
  parameterName: string;
  parameterType: string;
  parameterValue: string;
}

export interface StoredPrincipal {
  id: string;
  principalName: string;
  principalType: string;
  sequenceNumber: number;
  parameters: StoredParameter[];
}

export interface StoredHeader {
  headerName: string;
  headerValue: string;
  sequenceNumber: number;
}

export interface StoredExternalCredential {
  id: string;
  developerName: string;
  masterLabel: string;
  authenticationProtocol: string;
  authenticationProtocolVariant: string | null;
  parameters: StoredParameter[];
  principals: StoredPrincipal[];
  customHeaders: StoredHeader[];
}

export interface StoredNamedCredential {
  id: string;
  developerName: string;
  masterLabel: string;
  type: string;
  calloutUrl: string;
  externalCredential: string;
  description: string | null;
  allowMergeFieldsInBody: boolean;
  allowMergeFieldsInHeader: boolean;
  generateAuthorizationHeader: boolean;
  customHeaders: StoredHeader[];
}

export interface StoredCredential {
  externalCredential: string;
  principalName: string;
  principalType: string;
  credentials: Record<string, { value: string; encrypted: boolean }>;
}

export interface ConnectState {
  readonly externalCredentials: Map<string, StoredExternalCredential>;
  readonly namedCredentials: Map<string, StoredNamedCredential>;
  readonly credentialSecrets: Map<string, StoredCredential>;
  echoCredentialFailure: boolean;
  /**
   * GET /credential reports a configured credential that is not stored, so a
   * later PUT hits Salesforce's "use POST" error. This is a response shape,
   * not a one-shot fault.
   */
  rejectUnstoredCredentialPut: boolean;
}

export const createConnectState = (): ConnectState => ({
  externalCredentials: new Map(),
  namedCredentials: new Map(),
  credentialSecrets: new Map(),
  echoCredentialFailure: false,
  rejectUnstoredCredentialPut: false,
});

export const resetConnect = (state: ConnectState): void => {
  state.externalCredentials.clear();
  state.namedCredentials.clear();
  state.credentialSecrets.clear();
  state.echoCredentialFailure = false;
  state.rejectUnstoredCredentialPut = false;
};

const credentialKey = (externalCredential: string, principalName: string, principalType: string) =>
  `${externalCredential}\0${principalName}\0${principalType}`;

const parametersOf = (value: unknown): StoredParameter[] => {
  if (!Array.isArray(value)) {
    return [];
  }
  return value.flatMap((entry) => {
    if (entry === null || typeof entry !== "object") {
      return [];
    }
    const parameter = entry as Record<string, unknown>;
    if (
      typeof parameter.parameterName !== "string" ||
      typeof parameter.parameterType !== "string" ||
      typeof parameter.parameterValue !== "string"
    ) {
      return [];
    }
    return [
      {
        parameterName: parameter.parameterName,
        parameterType: parameter.parameterType,
        parameterValue: parameter.parameterValue,
      },
    ];
  });
};

const headersOf = (value: unknown): StoredHeader[] => {
  if (!Array.isArray(value)) {
    return [];
  }
  return value.flatMap((entry, index) => {
    if (entry === null || typeof entry !== "object") {
      return [];
    }
    const header = entry as Record<string, unknown>;
    if (typeof header.headerName !== "string" || typeof header.headerValue !== "string") {
      return [];
    }
    return [
      {
        headerName: header.headerName,
        headerValue: header.headerValue,
        sequenceNumber: typeof header.sequenceNumber === "number" ? header.sequenceNumber : index + 1,
      },
    ];
  });
};

const externalView = (state: ConnectState, credential: StoredExternalCredential): Record<string, unknown> => {
  const configured = [...state.credentialSecrets.values()].some(
    (secret) => secret.externalCredential === credential.developerName,
  );
  return {
    id: credential.id,
    developerName: credential.developerName,
    masterLabel: credential.masterLabel,
    authenticationProtocol: credential.authenticationProtocol,
    authenticationProtocolVariant: credential.authenticationProtocolVariant,
    authenticationStatus: configured ? "Configured" : "NotConfigured",
    parameters: credential.parameters.map((parameter) => ({ ...parameter, id: `0pe${parameter.parameterName}` })),
    principals: credential.principals.map((principal) => ({
      id: principal.id,
      principalName: principal.principalName,
      principalType: principal.principalType,
      sequenceNumber: principal.sequenceNumber,
      authenticationStatus: [...state.credentialSecrets.values()].some(
        (secret) =>
          secret.externalCredential === credential.developerName && secret.principalName === principal.principalName,
      )
        ? "Configured"
        : "NotConfigured",
      parameters: principal.parameters,
    })),
    customHeaders: credential.customHeaders,
    url: `/services/data/v68.0/named-credentials/external-credentials/${credential.developerName}`,
  };
};

const namedView = (credential: StoredNamedCredential): Record<string, unknown> => ({
  id: credential.id,
  developerName: credential.developerName,
  masterLabel: credential.masterLabel,
  type: credential.type,
  calloutUrl: credential.calloutUrl,
  calloutStatus: "Enabled",
  description: credential.description,
  externalCredentials: [{ developerName: credential.externalCredential }],
  customHeaders: credential.customHeaders,
  calloutOptions: {
    allowMergeFieldsInBody: credential.allowMergeFieldsInBody,
    allowMergeFieldsInHeader: credential.allowMergeFieldsInHeader,
    generateAuthorizationHeader: credential.generateAuthorizationHeader,
  },
  url: `/services/data/v68.0/named-credentials/named-credential-setup/${credential.developerName}`,
});

const credentialView = (secret: StoredCredential): Record<string, unknown> => ({
  externalCredential: secret.externalCredential,
  principalName: secret.principalName,
  principalType: secret.principalType,
  authenticationStatus: "Configured",
  credentials: Object.fromEntries(
    Object.entries(secret.credentials).map(([key, spec]) => [key, { value: spec.value, encrypted: spec.encrypted }]),
  ),
});

const parseCredentialBody = (body: Record<string, unknown> | undefined): StoredCredential | undefined => {
  if (body === undefined) {
    return undefined;
  }
  const externalCredential = typeof body.externalCredential === "string" ? body.externalCredential : undefined;
  const principalName = typeof body.principalName === "string" ? body.principalName : undefined;
  const principalType = typeof body.principalType === "string" ? body.principalType : undefined;
  const credentials = body.credentials;
  if (
    externalCredential === undefined ||
    principalName === undefined ||
    principalType === undefined ||
    credentials === null ||
    typeof credentials !== "object" ||
    Array.isArray(credentials)
  ) {
    return undefined;
  }
  const parsed: Record<string, { value: string; encrypted: boolean }> = {};
  for (const [key, spec] of Object.entries(credentials as Record<string, unknown>)) {
    if (spec === null || typeof spec !== "object" || Array.isArray(spec)) {
      return undefined;
    }
    const value = (spec as Record<string, unknown>).value;
    if (typeof value !== "string") {
      return undefined;
    }
    parsed[key] = { value, encrypted: (spec as Record<string, unknown>).encrypted === true };
  }
  return { externalCredential, principalName, principalType, credentials: parsed };
};

const record = (
  ctx: OrgContext,
  method: string,
  resource: string,
  path: string,
  id: string | undefined,
  body: unknown,
): void => {
  ctx.requests.push({
    method,
    resource,
    path,
    ...(id === undefined ? {} : { id }),
    ...(body === undefined ? {} : { body }),
  });
};

/** Connect REST named credentials. Returns undefined when the path is not this API. */
export const handleConnect = (
  ctx: OrgContext,
  method: string,
  url: URL,
  body: Record<string, unknown> | undefined,
): ApiResult | undefined => {
  const namedCredentialsRoute = url.pathname.match(/^\/services\/data\/v[\d.]+\/named-credentials\/(.+)$/);
  if (namedCredentialsRoute === null || namedCredentialsRoute[1] === undefined) {
    return undefined;
  }
  const tail = decodeURIComponent(namedCredentialsRoute[1]);
  const path = `${url.pathname}${url.search}`;
  const state = ctx.connect;
  if (/^named-credentials(?:\/|$)/.test(tail)) {
    record(ctx, method, "named-credentials", path, undefined, body);
    return apiError(404, "NOT_FOUND", "The requested resource does not exist");
  }

  if (tail === "external-credentials" || tail.startsWith("external-credentials/")) {
    const developerName = tail === "external-credentials" ? undefined : tail.slice("external-credentials/".length);
    record(ctx, method, "external-credentials", path, developerName, body);
    const fault = ctx.faults.take({ method, resource: "external-credentials", body });
    if (fault !== undefined) {
      return fault;
    }
    const find = (name: string) =>
      [...state.externalCredentials.values()].find((credential) => credential.developerName === name);
    if (method === "GET" && developerName === undefined) {
      return { status: 200, body: { externalCredentials: [...state.externalCredentials.values()].map((row) => externalView(state, row)) } };
    }
    if (method === "POST" && developerName === undefined) {
      const name = typeof body?.developerName === "string" ? body.developerName : undefined;
      if (name === undefined || typeof body?.authenticationProtocol !== "string") {
        return apiError(400, "REQUIRED_FIELD_MISSING", "developerName and authenticationProtocol are required");
      }
      if (find(name) !== undefined) {
        return apiError(400, "DUPLICATE_DEVELOPER_NAME", "duplicate developer name");
      }
      const id = ctx.store.nextId("0pt");
      const principals = Array.isArray(body.principals) ? body.principals : [];
      state.externalCredentials.set(id, {
        id,
        developerName: name,
        masterLabel: typeof body.masterLabel === "string" ? body.masterLabel : name,
        authenticationProtocol: body.authenticationProtocol,
        authenticationProtocolVariant:
          typeof body.authenticationProtocolVariant === "string" ? body.authenticationProtocolVariant : null,
        parameters: parametersOf(body.parameters),
        principals: principals.flatMap((entry, index) => {
          if (entry === null || typeof entry !== "object") {
            return [];
          }
          const principal = entry as Record<string, unknown>;
          if (typeof principal.principalName !== "string" || typeof principal.principalType !== "string") {
            return [];
          }
          return [
            {
              id: ctx.store.nextId("0pu"),
              principalName: principal.principalName,
              principalType: principal.principalType,
              sequenceNumber: typeof principal.sequenceNumber === "number" ? principal.sequenceNumber : index + 1,
              parameters: parametersOf(principal.parameters),
            },
          ];
        }),
        customHeaders: headersOf(body.customHeaders),
      });
      const stored = state.externalCredentials.get(id);
      return { status: 201, body: stored === undefined ? { id } : externalView(state, stored) };
    }
    if (developerName === undefined) {
      return apiError(400, "REQUIRED_FIELD_MISSING", "developerName is required");
    }
    const current = find(developerName);
    if (current === undefined) {
      return apiError(404, "NOT_FOUND", "The requested resource does not exist");
    }
    if (method === "GET") {
      return { status: 200, body: externalView(state, current) };
    }
    if (method === "PUT" && body !== undefined) {
      const principals = Array.isArray(body.principals) ? body.principals : [];
      const nextPrincipals = principals.flatMap((entry, index) => {
        if (entry === null || typeof entry !== "object") {
          return [];
        }
        const principal = entry as Record<string, unknown>;
        if (typeof principal.principalName !== "string" || typeof principal.principalType !== "string") {
          return [];
        }
        const existing = current.principals.find(
          (candidate) =>
            candidate.principalName === principal.principalName && candidate.principalType === principal.principalType,
        );
        return [
          {
            id: existing?.id ?? ctx.store.nextId("0pu"),
            principalName: principal.principalName,
            principalType: principal.principalType,
            sequenceNumber: typeof principal.sequenceNumber === "number" ? principal.sequenceNumber : index + 1,
            parameters: parametersOf(principal.parameters),
          },
        ];
      });
      const updated: StoredExternalCredential = {
        ...current,
        masterLabel: typeof body.masterLabel === "string" ? body.masterLabel : current.masterLabel,
        authenticationProtocol:
          typeof body.authenticationProtocol === "string" ? body.authenticationProtocol : current.authenticationProtocol,
        authenticationProtocolVariant:
          typeof body.authenticationProtocolVariant === "string"
            ? body.authenticationProtocolVariant
            : current.authenticationProtocolVariant,
        parameters: parametersOf(body.parameters),
        principals: nextPrincipals,
        customHeaders: headersOf(body.customHeaders),
      };
      state.externalCredentials.set(current.id, updated);
      return { status: 200, body: externalView(state, updated) };
    }
    if (method === "DELETE") {
      state.externalCredentials.delete(current.id);
      return { status: 204 };
    }
    return apiError(405, "METHOD_NOT_ALLOWED", `Unsupported ${method} external-credentials`);
  }

  if (tail === "named-credential-setup" || tail.startsWith("named-credential-setup/")) {
    const developerName = tail === "named-credential-setup" ? undefined : tail.slice("named-credential-setup/".length);
    record(ctx, method, "named-credential-setup", path, developerName, body);
    const fault = ctx.faults.take({ method, resource: "named-credential-setup", body });
    if (fault !== undefined) {
      return fault;
    }
    const find = (name: string) =>
      [...state.namedCredentials.values()].find((credential) => credential.developerName === name);
    const fromBody = (name: string, id: string, previous?: StoredNamedCredential): StoredNamedCredential | undefined => {
      const linked = Array.isArray(body?.externalCredentials) ? body.externalCredentials[0] : undefined;
      const linkedName =
        linked !== null && typeof linked === "object" && typeof (linked as Record<string, unknown>).developerName === "string"
          ? ((linked as Record<string, unknown>).developerName as string)
          : previous?.externalCredential;
      const calloutUrl = typeof body?.calloutUrl === "string" ? body.calloutUrl : previous?.calloutUrl;
      if (linkedName === undefined || calloutUrl === undefined) {
        return undefined;
      }
      const options =
        body?.calloutOptions !== null && typeof body?.calloutOptions === "object"
          ? (body.calloutOptions as Record<string, unknown>)
          : undefined;
      return {
        id,
        developerName: name,
        masterLabel: typeof body?.masterLabel === "string" ? body.masterLabel : (previous?.masterLabel ?? name),
        type: typeof body?.type === "string" ? body.type : (previous?.type ?? "SecuredEndpoint"),
        calloutUrl,
        externalCredential: linkedName,
        description: typeof body?.description === "string" ? body.description : (previous?.description ?? null),
        allowMergeFieldsInBody:
          typeof options?.allowMergeFieldsInBody === "boolean"
            ? options.allowMergeFieldsInBody
            : (previous?.allowMergeFieldsInBody ?? false),
        allowMergeFieldsInHeader:
          typeof options?.allowMergeFieldsInHeader === "boolean"
            ? options.allowMergeFieldsInHeader
            : (previous?.allowMergeFieldsInHeader ?? true),
        generateAuthorizationHeader:
          typeof options?.generateAuthorizationHeader === "boolean"
            ? options.generateAuthorizationHeader
            : (previous?.generateAuthorizationHeader ?? true),
        customHeaders: headersOf(body?.customHeaders),
      };
    };
    if (method === "GET" && developerName === undefined) {
      return { status: 200, body: { namedCredentials: [...state.namedCredentials.values()].map(namedView) } };
    }
    if (method === "POST" && developerName === undefined) {
      const name = typeof body?.developerName === "string" ? body.developerName : undefined;
      if (name === undefined) {
        return apiError(400, "REQUIRED_FIELD_MISSING", "developerName is required");
      }
      if (find(name) !== undefined) {
        return apiError(400, "DUPLICATE_DEVELOPER_NAME", "duplicate developer name");
      }
      const id = ctx.store.nextId("0XA");
      const stored = fromBody(name, id);
      if (stored === undefined) {
        return apiError(400, "REQUIRED_FIELD_MISSING", "calloutUrl and externalCredentials are required");
      }
      state.namedCredentials.set(id, stored);
      return { status: 201, body: namedView(stored) };
    }
    if (developerName === undefined) {
      return apiError(400, "REQUIRED_FIELD_MISSING", "developerName is required");
    }
    const current = find(developerName);
    if (current === undefined) {
      return apiError(404, "NOT_FOUND", "The requested resource does not exist");
    }
    if (method === "GET") {
      return { status: 200, body: namedView(current) };
    }
    if (method === "PUT") {
      const stored = fromBody(current.developerName, current.id, current);
      if (stored === undefined) {
        return apiError(400, "REQUIRED_FIELD_MISSING", "calloutUrl and externalCredentials are required");
      }
      state.namedCredentials.set(current.id, stored);
      return { status: 200, body: namedView(stored) };
    }
    if (method === "DELETE") {
      state.namedCredentials.delete(current.id);
      return { status: 204 };
    }
    return apiError(405, "METHOD_NOT_ALLOWED", `Unsupported ${method} named-credential-setup`);
  }

  if (tail === "credential") {
    record(ctx, method, "credential", path, undefined, body);
    const fault = ctx.faults.take({ method, resource: "credential", body });
    if (fault !== undefined) {
      return fault;
    }
    const queryExternal = url.searchParams.get("externalCredential") ?? undefined;
    const queryPrincipal = url.searchParams.get("principalName") ?? undefined;
    const queryType = url.searchParams.get("principalType") ?? undefined;
    if (method === "GET" || method === "DELETE") {
      if (queryExternal === undefined || queryPrincipal === undefined || queryType === undefined) {
        return apiError(400, "REQUIRED_FIELD_MISSING", "externalCredential, principalName, and principalType are required");
      }
      const key = credentialKey(queryExternal, queryPrincipal, queryType);
      const secret = state.credentialSecrets.get(key);
      const principalKnown = [...state.externalCredentials.values()].some(
        (credential) =>
          credential.developerName === queryExternal &&
          credential.principals.some((principal) => principal.principalName === queryPrincipal),
      );
      if (secret === undefined) {
        if (method === "GET" && (principalKnown || state.rejectUnstoredCredentialPut)) {
          return {
            status: 200,
            body: {
              externalCredential: queryExternal,
              principalName: queryPrincipal,
              principalType: queryType,
              authenticationStatus: state.rejectUnstoredCredentialPut ? "Configured" : "NotConfigured",
              credentials: state.rejectUnstoredCredentialPut
                ? {
                    clientId: { encrypted: false, value: "stale-client-id" },
                    clientSecret: { encrypted: true, value: "stale-client-secret" },
                  }
                : {},
            },
          };
        }
        return apiError(404, "NOT_FOUND", "The requested resource does not exist");
      }
      if (method === "DELETE") {
        state.credentialSecrets.delete(key);
        return { status: 204 };
      }
      return { status: 200, body: credentialView(secret) };
    }
    const parsed = parseCredentialBody(body);
    if (parsed === undefined) {
      return apiError(400, "REQUIRED_FIELD_MISSING", "credential identity and values are required");
    }
    const key = credentialKey(parsed.externalCredential, parsed.principalName, parsed.principalType);
    if (method === "POST") {
      if (state.credentialSecrets.has(key)) {
        return apiError(400, "DUPLICATE_VALUE", "duplicate credential");
      }
      state.credentialSecrets.set(key, parsed);
      return { status: 201, body: credentialView(parsed) };
    }
    if (method === "PUT") {
      if (!state.credentialSecrets.has(key)) {
        return apiError(
          400,
          "INVALID_INPUT",
          `There are no existing authentication credentials to update for the principal "${parsed.principalName}". Use the POST method to create them.`,
        );
      }
      state.credentialSecrets.set(key, parsed);
      return { status: 200, body: credentialView(parsed) };
    }
    return apiError(405, "METHOD_NOT_ALLOWED", `Unsupported ${method} credential`);
  }

  return apiError(404, "NOT_FOUND", `No route ${url.pathname}`);
};

export { credentialKey, parseCredentialBody };
