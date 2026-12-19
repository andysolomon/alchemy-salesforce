export {
  MetadataPackage,
  type MetadataPackageAttributes,
  type MetadataPackageDeletionPolicy,
  type MetadataPackageProps,
} from "./MetadataPackage.js";
export type { DestructiveMember, PackageFileEntry } from "./metadata.js";
export {
  AUTH_PROVIDER_TYPES,
  AuthProvider,
  PKCE_PROVIDER_TYPES,
  type AuthProviderAttributes,
  type AuthProviderInput,
  type AuthProviderProps,
  type AuthProviderType,
} from "./AuthProvider.js";
export { CONSUMER_SECRET_PLACEHOLDER, isConsumerSecretPlaceholder } from "./authProviderSecrets.js";
export {
  CSP_CONTEXTS,
  CspTrustedSite,
  type CspContext,
  type CspDirectives,
  type CspTrustedSiteAttributes,
  type CspTrustedSiteProps,
} from "./CspTrustedSite.js";
export {
  CorsAllowedOrigin,
  type CorsAllowedOriginAttributes,
  type CorsAllowedOriginProps,
} from "./CorsAllowedOrigin.js";
export {
  IFRAME_CONTEXTS,
  IframeWhiteListUrl,
  type IframeContext,
  type IframeWhiteListUrlAttributes,
  type IframeWhiteListUrlProps,
} from "./IframeWhiteListUrl.js";
export {
  DELETION_POLICIES,
  ExternalClientApp,
  IP_RELAXATIONS,
  REFRESH_TOKEN_POLICIES,
  REFRESH_TOKEN_UNITS,
  SESSION_LEVELS,
  type DeletionPolicy,
  type ExternalClientAppAttributes,
  type ExternalClientAppInput,
  type ExternalClientAppProps,
  type IpRelaxation,
  type PermittedUsers,
  type RefreshTokenPolicy,
  type RefreshTokenSettings,
  type RefreshTokenUnit,
  type SessionLevel,
} from "./ExternalClientApp.js";
export {
  AUTHENTICATION_PROTOCOLS,
  ExternalCredential,
  OAUTH_PROTOCOL_VARIANTS,
  PRINCIPAL_TYPES,
  type AuthenticationProtocol,
  type ExternalCredentialAttributes,
  type ExternalCredentialParameter,
  type ExternalCredentialPrincipalAttributes,
  type ExternalCredentialProps,
  type OAuthProtocolVariant,
  type PrincipalType,
} from "./ExternalCredential.js";
export {
  ExternalCredentialPrincipalAccess,
  type ExternalCredentialPrincipalAccessAttributes,
  type ExternalCredentialPrincipalAccessProps,
} from "./ExternalCredentialPrincipalAccess.js";
export {
  ExternalCredentialSecret,
  type ExternalCredentialSecretAttributes,
  type ExternalCredentialSecretInput,
  type ExternalCredentialSecretProps,
} from "./ExternalCredentialSecret.js";
export {
  NamedCredential,
  type NamedCredentialAttributes,
  type NamedCredentialProps,
} from "./NamedCredential.js";
export { Org, type OrgAttributes, type OrgProps } from "./Org.js";
export {
  PermissionSetAssignment,
  type PermissionSetAssignmentAttributes,
  type PermissionSetAssignmentProps,
} from "./PermissionSetAssignment.js";
export {
  PermissionSetLicenseAssign,
  type PermissionSetLicenseAssignAttributes,
  type PermissionSetLicenseAssignProps,
} from "./PermissionSetLicenseAssign.js";
export {
  PermissionSetGroupAssignment,
  type PermissionSetGroupAssignmentAttributes,
  type PermissionSetGroupAssignmentProps,
} from "./PermissionSetGroupAssignment.js";
export { Providers, providers } from "./Providers.js";
export {
  RedirectWhitelistUrl,
  type RedirectWhitelistUrlAttributes,
  type RedirectWhitelistUrlProps,
} from "./RedirectWhitelistUrl.js";
export {
  RemoteSiteSetting,
  type RemoteSiteSettingAttributes,
  type RemoteSiteSettingProps,
} from "./RemoteSiteSetting.js";
export {
  SCRATCH_EDITIONS,
  ScratchOrg,
  type ScratchEdition,
  type ScratchOrgAttributes,
  type ScratchOrgProps,
} from "./ScratchOrg.js";
export {
  SalesforceApiError,
  SalesforceAuthError,
  SalesforceCliError,
  SalesforceValidationError,
  isNotFound,
} from "./errors.js";
export { DataSeed, type DataSeedInput } from "./DataSeed.js";
export { seedRef, type SeedRecipe, type SeedGroup, type SeedRef, type SeedContext } from "./seedRecipe.js";
