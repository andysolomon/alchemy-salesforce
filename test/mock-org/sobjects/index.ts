import {
  account,
  activeScratchOrg,
  apexClass,
  contact,
  opportunity,
  organization,
  permissionSet,
  permissionSetGroup,
  permissionSetLicense,
  profile,
  user,
} from "./query-only.js";
import { authProvider } from "./auth-provider.js";
import { permissionSetAssignment, permissionSetLicenseAssign, setupEntityAccess } from "./assignments.js";
import { corsWhitelistEntry } from "./cors-whitelist-entry.js";
import { cspTrustedSite } from "./csp-trusted-site.js";
import { iframeWhiteListUrl } from "./iframe-white-list-url.js";
import { redirectWhitelistUrl } from "./redirect-whitelist-url.js";
import { externalClientApplication } from "./external-client-app.js";
import { remoteProxy } from "./remote-proxy.js";
import type { SObjectHandler } from "./handler.js";

/** Every sObject the mock implements. Add a module and a line here. */
export const sobjectHandlers: readonly SObjectHandler[] = [
  cspTrustedSite,
  corsWhitelistEntry,
  iframeWhiteListUrl,
  redirectWhitelistUrl,
  permissionSetAssignment,
  permissionSetLicenseAssign,
  setupEntityAccess,
  authProvider,
  remoteProxy,
  externalClientApplication,
  user,
  permissionSet,
  permissionSetGroup,
  permissionSetLicense,
  apexClass,
  profile,
  activeScratchOrg,
  organization,
  account,
  contact,
  opportunity,
];

export const handlerMap = (): Map<string, SObjectHandler> => new Map(sobjectHandlers.map((handler) => [handler.name, handler]));
