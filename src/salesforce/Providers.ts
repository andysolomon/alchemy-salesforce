import * as Provider from "alchemy/Provider";
import * as Layer from "effect/Layer";
import { AuthProviderProvider, AuthProviderResource } from "./AuthProvider.js";
import { MetadataPackage, MetadataPackageProvider } from "./MetadataPackage.js";
import { CspTrustedSite, CspTrustedSiteProvider } from "./CspTrustedSite.js";
import { OrgDirectoryLive } from "./connection.js";
import { CorsAllowedOrigin, CorsAllowedOriginProvider } from "./CorsAllowedOrigin.js";
import { IframeWhiteListUrl, IframeWhiteListUrlProvider } from "./IframeWhiteListUrl.js";
import { ExternalClientAppProvider, ExternalClientAppResource } from "./ExternalClientApp.js";
import { ExternalCredential, ExternalCredentialProvider } from "./ExternalCredential.js";
import {
  ExternalCredentialPrincipalAccess,
  ExternalCredentialPrincipalAccessProvider,
} from "./ExternalCredentialPrincipalAccess.js";
import {
  ExternalCredentialSecretProvider,
  ExternalCredentialSecretResource,
} from "./ExternalCredentialSecret.js";
import { NamedCredential, NamedCredentialProvider } from "./NamedCredential.js";
import { DataSeedResource, DataSeedProvider } from "./DataSeed.js";
import { Org, OrgProvider } from "./Org.js";
import { PermissionSetAssignment, PermissionSetAssignmentProvider } from "./PermissionSetAssignment.js";
import { PermissionSetLicenseAssign, PermissionSetLicenseAssignProvider } from "./PermissionSetLicenseAssign.js";
import {
  PermissionSetGroupAssignment,
  PermissionSetGroupAssignmentProvider,
} from "./PermissionSetGroupAssignment.js";
import { RedirectWhitelistUrl, RedirectWhitelistUrlProvider } from "./RedirectWhitelistUrl.js";
import { RemoteSiteSetting, RemoteSiteSettingProvider } from "./RemoteSiteSetting.js";
import { ScratchOrg, ScratchOrgProvider } from "./ScratchOrg.js";

/**
 * Same shape as Alchemy's built-in bundles (`Cloudflare.providers()`).
 * `OrgDirectoryLive` is in the output so every resource resolves its own
 * org at apply time. Tokens never enter resource state.
 */
export class Providers extends Provider.ProviderCollection<Providers>()("Salesforce") {}

export const providers = () =>
  Layer.effect(
    Providers,
    Provider.collection([
      Org,
      ScratchOrg,
      DataSeedResource,
      CspTrustedSite,
      CorsAllowedOrigin,
      IframeWhiteListUrl,
      RedirectWhitelistUrl,
      PermissionSetAssignment,
      PermissionSetLicenseAssign,
      PermissionSetGroupAssignment,
      RemoteSiteSetting,
      AuthProviderResource,
      ExternalClientAppResource,
      ExternalCredential,
      NamedCredential,
      ExternalCredentialSecretResource,
      ExternalCredentialPrincipalAccess,
      MetadataPackage,
    ]),
  ).pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        OrgProvider,
        ScratchOrgProvider,
        DataSeedProvider,
        CspTrustedSiteProvider,
        CorsAllowedOriginProvider,
        IframeWhiteListUrlProvider,
        RedirectWhitelistUrlProvider,
        PermissionSetAssignmentProvider,
        PermissionSetLicenseAssignProvider,
        PermissionSetGroupAssignmentProvider,
        RemoteSiteSettingProvider,
        AuthProviderProvider,
        ExternalClientAppProvider,
        ExternalCredentialProvider,
        NamedCredentialProvider,
        ExternalCredentialSecretProvider,
        ExternalCredentialPrincipalAccessProvider,
        MetadataPackageProvider,
      ),
    ),
    Layer.provideMerge(OrgDirectoryLive),
  );
