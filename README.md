# alchemy-salesforce

Alchemy provider for Salesforce org configuration. It manages scratch orgs, auth providers, CSP trusted sites, CORS allowed origins, trusted domains for inline frames, redirect allowlist URLs, remote site settings, permission set, permission set group, and permission set license assignments, external client apps, external credentials, named credentials, credential secrets, and principal access.

Because Alchemy reads the org back, the same stack also gives you `alchemy drift` for Salesforce: a nightly job can report a trusted site, CORS origin, iframe domain, redirect URL, or credential that someone changed by hand in Setup.

The public surface matches Alchemy's built-in providers: an Effect `Layer` from `providers()`, and resource constructors you `yield*` inside a stack.

```ts
import { localState, Stack } from "alchemy";
import * as Salesforce from "alchemy-salesforce";

export default Stack("SalesforceOrg", {
  providers: Salesforce.providers(),
  state: localState(),
}, program);
```

Built for Alchemy v2 (`alchemy@2.0.0-beta.87`), Effect `4.1.4`, and Node.js `>=24.11.1`.

## Install

Install from npm in your Alchemy project:

```sh
npm install alchemy-salesforce alchemy@2.0.0-beta.87 effect@4.1.4 @effect/platform-node@4.1.4
```

`alchemy`, `effect`, and `@effect/platform-node` are peer dependencies. Keep them on these versions so resource identity and the Effect runtime match.

To work on the provider itself:

```sh
npm install
npm run typecheck
npm test
npm run build
```

`npm test` talks to a local HTTP mock. It does not call Salesforce and it does not need the `sf` CLI.

## Auth and `Org` binding

Handlers resolve a connection the first time they call the API, then reuse it for the process. The access token is an Effect `Redacted` value. It is not written to Alchemy state and it is not passed on the `sf` command line.

Resolution order:

1. **Static credentials for the default org**, when both values are set. Either pair works: `SF_INSTANCE_URL` + `SF_ACCESS_TOKEN`, or `SALESFORCE_INSTANCE_URL` + `SALESFORCE_ACCESS_TOKEN`. Setting only one of the pair is an error. This path does not spawn `sf`.
2. **`SF_ORG_CREDENTIALS`**, a JSON object keyed by sf alias. Each entry has `instanceUrl` and `accessToken`, and may include `orgId`, `username`, and `apiVersion`. An explicit alias uses only its own entry.
3. **Salesforce CLI**, otherwise.
   - Alias: the resource's `targetOrg`, then `SF_TARGET_ORG`, then `SALESFORCE_TARGET_ORG`, then the Alchemy stage name, then `ALCHEMY_STAGE`.
   - `sf org display --target-org <alias> --json` supplies `instanceUrl`, `apiVersion`, `username`, and `id`.
   - Current CLI builds redact `accessToken` in that output. When the value is missing or contains `REDACTED`, the provider runs `sf org auth show-access-token --target-org <alias> --json --no-prompt`.
4. **API version**: `SF_API_VERSION`, then the version reported by `sf org display` or the credentials entry, then `68.0` (Winter '27).

An explicit `targetOrg` never falls through to the process-wide `SF_ACCESS_TOKEN`. Each alias has its own cached URL and token. Logs include the alias and instance URL, not the token.

Authorize an org once, then deploy with a stable stage so state does not follow a `live_$USER` stage name:

```sh
sf org login web --alias dev
npx alchemy plan --stage dev
npx alchemy deploy --stage dev --yes
```

For a sandbox, pass `--instance-url` to `sf org login web`. The alias is what later deploys use.

`Salesforce.Org` does not create or delete anything in Salesforce. It resolves an alias to `orgId`, `instanceUrl`, `username`, `apiVersion`, and `graphqlUrl` (`{instanceUrl}/services/data/v{apiVersion}/graphql`). Other resources take `targetOrg: org.alias` and endpoint URLs from `org.instanceUrl`, so stack files do not hard-code instance URLs. Changing the alias replaces the resource. `list` is empty and nuke is skipped: this provider will not log you out of orgs the stack does not own.

Omit `targetOrg` and the resource uses the default connection (`SF_TARGET_ORG`, otherwise the Alchemy stage).

See `examples/single-org.ts` and `examples/multi-org.ts`.

## Examples

| Example | What it shows |
| --- | --- |
| [`examples/single-org.ts`](examples/single-org.ts) | One org per stage: trusted site, remote site, permission set assignment |
| [`examples/multi-org.ts`](examples/multi-org.ts) | Two orgs wired together with OAuth client credentials, without hard-coded URLs |
| [`examples/scratch-org.ts`](examples/scratch-org.ts) | A disposable scratch org per stage: create it, push source with `Command.Exec`, assign a permission set group, allow a local dev server through CORS |
| [`examples/salesforce-cloudflare/`](examples/salesforce-cloudflare) | A Cloudflare Worker and the Named Credential that calls it, in one stack. The Worker URL and shared secret never get copied by hand |
| [`examples/github-actions/`](examples/github-actions) | Workflows: plan on pull requests, deploy uat then prod, nightly drift issues, a scratch org per pull request |

## Resources

| Resource | Create / update | Delete | Read / list |
| --- | --- | --- | --- |
| `Org` | No Salesforce write. Resolves an alias | No-op | The named alias. `list` is empty |
| `ScratchOrg` | `sf org create scratch` from a Dev Hub. Adopts a live scratch org already under the alias | `sf org delete scratch`, or delete the Dev Hub's `ActiveScratchOrg` row when the alias is not authorized here | `sf org display`, then the Dev Hub. `list` is empty |
| `CspTrustedSite` | REST sObject `CspTrustedSite` | DELETE that row | SOQL / sObject retrieve |
| `CorsAllowedOrigin` | REST sObject `CorsWhitelistEntry` | DELETE that row | SOQL / sObject retrieve |
| `IframeWhiteListUrl` | REST sObject `IframeWhiteListUrl` | DELETE that row | SOQL / sObject retrieve. `Url` is the natural key |
| `RedirectWhitelistUrl` | REST sObject `RedirectWhitelistUrl` | DELETE that row | SOQL / sObject retrieve |
| `PermissionSetAssignment` | POST an assignment of an existing permission set to an existing user | DELETE that row (unassign) | SOQL. A new user or permission set is a replace |
| `PermissionSetLicenseAssign` | POST an assignment of an existing permission set license to an existing user | DELETE that row (unassign) | SOQL. A new user or license is a replace |
| `PermissionSetGroupAssignment` | POST a `PermissionSetAssignment` with `PermissionSetGroupId` | DELETE that row (unassign) | SOQL. A new user or group is a replace. `list` is empty |
| `RemoteSiteSetting` | Tooling `RemoteProxy` via `FullName` + `Metadata` | DELETE, or deactivate when the API refuses DELETE | Tooling query on `SiteName` |
| `AuthProvider` | REST sObject `AuthProvider`. `ConsumerSecret` is sent on create only | DELETE that row | SOQL, then sObject retrieve. `list` is the default org only |
| `ExternalClientApp` | Metadata API deploy of the five External Client App parts. Check-only, then the real deploy | `deletionPolicy: "retain"` (default) drops state and leaves the org. `"delete"` deploys `destructiveChanges.xml` | SOQL `ExternalClientApplication` (`0xI`), then SOAP `readMetadata`. `list` is the default org only |
| `ExternalCredential` | Connect REST `POST` / `PUT /named-credentials/external-credentials` | DELETE that developer name (404 is already gone) | GET by developer name. `list` is the default org only |
| `NamedCredential` | Connect REST `POST` / `PUT /named-credentials/named-credential-setup` | DELETE that developer name | GET by developer name. `list` is the default org only |
| `ExternalCredentialSecret` | Connect REST `POST` when the principal has no credentials, otherwise `PUT /named-credentials/credential` | DELETE that principal's credential | GET. `list` is empty |
| `ExternalCredentialPrincipalAccess` | POST `SetupEntityAccess` (`ParentId` + `SetupEntityId`) | DELETE that row. The sObject is not updateable, so a new permission set or principal is a replace | SOQL on the pair. `list` is empty |

`alchemy unsafe nuke` is skipped on every resource. `alchemy destroy` deletes only rows recorded in this stack's state.

### `Org`

```ts
const org = yield* Salesforce.Org("Org", { alias: "dev" });
```

Outputs: `alias`, `orgId`, `instanceUrl`, `username`, `apiVersion`, `graphqlUrl`. A plan that is a noop because the alias did not change does not call `sf` again. `alchemy deploy --force` reconciles it.

### `ScratchOrg`

Creates a scratch org from a Dev Hub with the Salesforce CLI, and exposes the same outputs as `Org` (`alias`, `orgId`, `instanceUrl`, `username`, `apiVersion`, `graphqlUrl`) plus `devHub`, `expirationDate`, and `edition`. Other resources take `targetOrg: scratch.alias`, which also makes them wait for the org.

```ts
const scratch = yield* Salesforce.ScratchOrg("Scratch", {
  alias: "pr-42",
  devHub: "devhub",
  definitionFile: "config/project-scratch-def.json",
  durationDays: 3,
});
```

- `definitionFile`, `edition`, `durationDays` (1 to 30, default 7), `noNamespace`, `devHub`, and `alias` are read only at creation. Changing one **replaces** the org: the old one is deleted first. `waitMinutes` (default 10) is not a replacement trigger.
- With no definition file, the edition defaults to `developer`. With both, `edition` overrides the file, as it does in `sf`.
- Reconcile adopts a live scratch org already authorized under the alias. It refuses an alias that points at a sandbox or production org (no `devHubId` or `expirationDate` in `sf org display`), so it can never later delete one.
- An expired org, or one whose refresh token died with it, is logged out and created again.
- Delete runs `sf org delete scratch` only when the alias still resolves to the org id in state. If the alias was reassigned, the provider logs a warning and leaves that org alone.

**On CI runners.** A runner that did not create the org has no local login for the alias. Destroy then deletes the Dev Hub's `ActiveScratchOrg` row, which deletes the org, so closing a pull request cleans up even on a fresh runner. Redeploy checks the Dev Hub first and, if the org is still active, logs back in with `sf org login jwt` using `SF_JWT_CLIENT_ID` and `SF_JWT_KEY_FILE` (the Dev Hub connected app's consumer key and private key; `SF_JWT_INSTANCE_URL` defaults to `https://test.salesforce.com`). Without those it fails with instructions rather than creating a second org.

Pushing source is not this provider's job. `examples/scratch-org.ts` runs `sf project deploy start` with Alchemy's `Command.Exec`, and feeds its output into later resources so they wait for the deploy.

### `DataSeed`

Seed a scratch org with named groups of related records. Pass both outputs from the same `ScratchOrg`. Before writing, the provider queries the authenticated organization's ID, sandbox flag and trial expiration. It requires a matching ID, `IsSandbox = true` and a populated expiration date. There is no bypass.

```ts
const seed = yield* Salesforce.DataSeed("PreviewData", {
  targetOrg: scratch.alias,
  orgId: scratch.orgId,
  seed: 42,
  recipe: {
    customer: { object: "Account", fields: { Name: "Preview Manufacturing" } },
    people: {
      object: "Contact",
      count: 3,
      fields: ({ faker }) => ({
        LastName: faker.person.lastName(),
        AccountId: Salesforce.seedRef("customer"),
      }),
    },
  },
});
```

`seedRef(group, index)` addresses a zero-based record within a group and defaults to index zero. Groups can appear in any order. Generators receive the record index and a recipe-local seeded Faker instance with a fixed reference date. Use pure generators to keep plans repeatable. Field names are Salesforce API names and custom fields must already exist. [Complete scratch-org example](examples/scratch-org-seed.ts).

A group can list its records instead of a count, and a listed record can have a `name`. `seedRef(group, name)` then follows that record when the list is reordered:

```ts
recipe: {
  accounts: {
    object: "Account",
    records: [
      { name: "pilot", fields: { Name: "Pilot Co" } },
      { name: "renewal", fields: { Name: "Renewal Co" } },
    ],
  },
  buyer: {
    object: "Contact",
    fields: { LastName: "Buyer", AccountId: Salesforce.seedRef("accounts", "renewal") },
  },
}
```

A field value is a string, number, boolean, `null`, `seedRef()` or a `Date`. A `Date` is written as its UTC calendar date (`YYYY-MM-DD`), which suits Date fields such as `CloseDate`. For a Date/Time field, pass `date.toISOString()`.

- **Apply.** A connected single-root recipe within Salesforce's 500-node, 15-level and 15-object-type limits uses one atomic Composite Graph. Other recipes use all-or-none sObject Collections of up to 200 records per object and dependency level. [Salesforce graph limits](https://developer.salesforce.com/docs/platform/api-rest/guide/resources-composite-graph-limits.html).
- **State.** Alchemy persists the alias and org ID for safe routing, a digest of the evaluated recipe, numeric seed, counts and every inserted ID grouped by dependency level. Field values and generator functions stay in memory. Tracking every ID lets destroy target the exact fixtures, including when unrelated records have identical field values.
- **Redeploy.** Identical materialized content and seed produce a no-op. Changing either replaces the fixtures, deleting children before parents. Destroy tolerates missing records, a deleted org reported by Salesforce, or an alias reassigned to another org. An unchanged recipe leaves manual edits alone.
- **Recovery.** After a reported batch failure the provider attempts to remove earlier successful batches. If Salesforce commits a request but its response or the subsequent Alchemy state write is lost, some IDs can be unknown. Recreate the disposable scratch org before retrying in that case. Keep unrelated records independent of fixtures to avoid Salesforce cascade or restricted-delete behavior.
- **Errors.** A recipe problem fails the apply before any request and names the group, record and field, for example `Group "people" record 0 field AccountId references group "missing", which is not in the recipe.` When Salesforce rejects a record, the error carries its status code and message, with recipe string values of four or more characters replaced by `[redacted]`.

### `CspTrustedSite`

REST sObject, not a metadata zip. At least one directive must be true. `isActive` is required so a deploy cannot quietly flip an existing site. Field changes, including the developer name, are patched in place. The Salesforce id is the stable attribute. An existing row with the same developer name is adopted and patched.

`context` is one of `All`, `Communities`, `FieldServiceMobileExtension`, `LEX`, `LightningOut`, `VisualForce`. The API spells `VisualForce` with a capital F.

```ts
const trustedSite = yield* Salesforce.CspTrustedSite("ExampleSite", {
  targetOrg: org.alias,
  name: "ExampleSite",
  label: "Example site",
  endpointUrl: "https://example.com",
  context: "All",
  isActive: false,
  directives: { connectSrc: true },
});
```

Camera and microphone permission-policy fields are not managed.

### `CorsAllowedOrigin`

Setup's CORS allowed origin list, which lets browser JavaScript on that origin call the org's REST APIs. The sObject is `CorsWhitelistEntry`. An existing row with the same developer name is adopted and patched.

`urlPattern` is an origin, not a URL with a path. Salesforce requires HTTPS except for localhost. A leading wildcard subdomain is allowed. A trailing slash is removed. Anything else is rejected before a request is sent.

```ts
yield* Salesforce.CorsAllowedOrigin("LocalDev", {
  targetOrg: org.alias,
  name: "Local_Dev_Server",
  urlPattern: "http://localhost:5173", // or https://*.example.com
});
```

### `IframeWhiteListUrl`

Setup's trusted domains for inline frames. The REST sObject is `IframeWhiteListUrl` (`Url`, `Context`). Metadata `IframeWhiteListUrlSettings` is an org-wide settings bundle, so this resource follows the same per-row REST shape as CORS and CSP trusted sites. An existing row with the same `Url` is adopted and patched. Changing the URL or the context updates that row in place.

`url` is a domain. Salesforce documents `example.com`, `*example.com`, and `https://example.com`. A `*.example.com` host is accepted too. A trailing slash is removed. A path or an `http://` URL is rejected before a request is sent.

`context` is required. On API 68 the restricted picklist is `DCH_ADDIN_APP`, `LightningOut`, `Surveys`, `UIEmbedding`, and `VisualforcePages`.

```ts
yield* Salesforce.IframeWhiteListUrl("Surveys", {
  targetOrg: org.alias,
  url: "https://surveys.example.com",
  context: "Surveys",
});
```

### `RedirectWhitelistUrl`

One trusted URL for redirects, stored as the `RedirectWhitelistUrl` sObject (`DeveloperName`, `MasterLabel`, `Url`). The Metadata API type has the same name; create, update, and delete go through REST, as they do for CORS. An existing row with the same developer name is adopted and patched.

`name` is the developer name and can be 80 characters. `url` accepts `example.com`, `*.example.com`, and `https://example.com`, including a path. The host may contain a `*` wildcard. `malformed^url.example.com` and `https://{subdomain}.example.com` are rejected before a request is sent.

```ts
yield* Salesforce.RedirectWhitelistUrl("PartnerSite", {
  targetOrg: org.alias,
  name: "Partner_Site",
  url: "https://partner.example.com",
});
```

### `PermissionSetGroupAssignment`

Assigns an **existing** permission set group to an **existing** user: a `PermissionSetAssignment` row with `PermissionSetGroupId` set. The group is matched on `DeveloperName` plus optional `NamespacePrefix`. A group whose `Status` is `Failed` is reported before any write. Changing the user or group is a replace.

```ts
yield* Salesforce.PermissionSetGroupAssignment("SalesOps", {
  targetOrg: org.alias,
  permissionSetGroup: "Sales_Ops",
  username,
});
```

`list` is empty: assignment rows carry no Alchemy ownership tag.

### `PermissionSetAssignment`

Assigns an **existing** permission set to an **existing** user. This does not create either record. The user is matched on `User.Username`. The permission set is matched on `Name` plus optional `NamespacePrefix`, with `IsOwnedByProfile = false`. Do not split the name on `__`. Pass `namespace` only for a namespaced permission set.

Changing the username or the permission set is a **replace**: Alchemy deletes the old row, then creates the new one. Assignment rows cannot be updated in place.

```ts
const assignment = yield* Salesforce.PermissionSetAssignment("ExampleAccess", {
  targetOrg: org.alias,
  permissionSet: "Example_Access",
  username, // Config.NonEmptyString("SF_USERNAME")
});
```

### `PermissionSetLicenseAssign`

Assigns an **existing** permission set license to an **existing** user. This does not create either record. The user is matched on `User.Username`. The license is matched on `PermissionSetLicense.DeveloperName`. A license whose `Status` is anything other than `Active` is reported before a new row is inserted. An assignment that already exists is adopted.

`PermissionSetLicenseAssign` has no `update()`. Changing the username or the license is a **replace**: Alchemy deletes the old row, then creates the new one.

```ts
yield* Salesforce.PermissionSetLicenseAssign("SalesUser", {
  targetOrg: org.alias,
  permissionSetLicense: "SalesUserPsl",
  username, // Config.NonEmptyString("SF_USERNAME")
});
```

### `RemoteSiteSetting`

Tooling API `RemoteProxy`. Create and update send only `FullName` and `Metadata` (`url`, `isActive`, `disableProtocolSecurity`, `description`). Top-level `SiteName` or `EndpointUrl` returns `FIELD_INTEGRITY_EXCEPTION`. Query reads `SiteName`, `EndpointUrl`, `IsActive`, `ProtocolMismatch` (that is `disableProtocolSecurity`), and `Description`.

Published REST methods are GET, HEAD, PATCH, POST, and Query. SOAP has no `delete()`. Destroy sends DELETE and, on HTTP 405 or `METHOD_NOT_ALLOWED`, PATCHes the row inactive instead of failing the stack. A live org may therefore keep the row and mark it inactive.

```ts
const remoteSite = yield* Salesforce.RemoteSiteSetting("ExampleRemote", {
  targetOrg: org.alias,
  siteName: "ExampleRemote",
  endpointUrl: org.instanceUrl,
  isActive: true,
  disableProtocolSecurity: false,
});
```

### `AuthProvider`

REST sObject `AuthProvider`. Create, update, delete, and query are supported. This is the Setup auth provider (Facebook, OpenID Connect, Salesforce, Apple, and the other `ProviderType` values), not an External Client App.

`DeveloperName` is the URL suffix, at most 32 characters. `FriendlyName` is the label, at most 32 characters. `ConsumerKey`, `ConsumerSecret`, and Apple `EcKey` are accepted as a string or `Redacted.make(value)`. They are held in process memory for the apply. They are not resource props.

State stores `consumerKeySha256`, `consumerSecretSha256`, and `ecKeySha256`. It does not store the key, the secret, the Apple key, or the metadata placeholder.

`ConsumerSecret` is create-only. The object reference lists it as Create and Nillable, and says that after you set it you cannot change the value. A later deploy that passes a different secret fails before any write. Delete the row and create it again to use a new secret. An update of the label or the consumer key does not include `ConsumerSecret`.

Metadata retrieve does not return the secret. If a consumer secret is defined, the export is the placeholder `Placeholder_Value`, not the secret and not an encrypted value. The provider treats that placeholder, and an all-asterisk mask, as "a secret exists, but this is not it." The placeholder is never written to state and never sent back. A retrieve that returns the real secret is hashed in memory, compared with the digest, and dropped. A mismatch fails the apply. The secret text is not stored and is not sent back.

Salesforce-managed providers (Facebook, Google, Salesforce, and the other managed types) leave `authorizeUrl`, `tokenUrl`, `userInfoUrl`, `defaultScopes`, `consumerKey`, and `consumerSecret` blank. If any one of those is set, both the consumer key and the consumer secret are required. `OpenIdConnect` also requires the three endpoint URLs. `Apple` requires the 10-character `appleTeam` and `ecKey`. `Custom` requires `customMetadataTypeRecord` (15 characters) and an existing Apex `plugin`. `registrationHandler` is an existing Apex class and requires `executionUser` (`User.Username`).

`OptionsIncludeOrgIdInId` (`includeOrgIdInIdentifier`) cannot be turned off after it is enabled. `OptionsIsPkceEnabled` is only valid for Custom, Facebook, Google, Microsoft, OpenIdConnect, and Salesforce. `sendSecretInApis` defaults to true. Turning it off does not make metadata retrieve return the secret. The placeholder is still not the secret.

Read-only kickoff URLs (`linkKickoffUrl`, `oauthKickoffUrl`, `ssoKickoffUrl`) are recorded from the org. They are not configured here. Changing `targetOrg` replaces the row. An existing developer name is adopted and patched. `list` reads the default org and returns digests, never the key or secret. Nuke is skipped.

```ts
const provider = yield* Salesforce.AuthProvider("GoogleLogin", {
  targetOrg: org.alias,
  developerName: "GoogleLogin",
  friendlyName: "Google",
  providerType: "OpenIdConnect",
  consumerKey: Redacted.make(clientId),
  consumerSecret: Redacted.make(clientSecret),
  authorizeUrl: "https://accounts.google.com/o/oauth2/v2/auth",
  tokenUrl: "https://oauth2.googleapis.com/token",
  userInfoUrl: "https://openidconnect.googleapis.com/v1/userinfo",
  defaultScopes: "openid email",
  pkceEnabled: true,
  sendClientCredentialsInHeader: true,
});
```

`provider.consumerKeySha256` is the digest of the key. Compare another key with `sha256(key)` in memory. Do not log `consumerKey` or `consumerSecret`.

### `ExternalClientApp`

External Client Apps have no REST or Tooling sObject create, update, or delete. They are five Metadata API parts:

| Part | Full name |
| --- | --- |
| `ExternalClientApplication` | `developerName` |
| `ExtlClntAppOauthSettings` | `<developerName>_Oauth` |
| `ExtlClntAppGlobalOauthSettings` | `<developerName>_GlblOauth` |
| `ExtlClntAppOauthConfigurablePolicies` | `<developerName>_OauthPlcy` |
| `ExtlClntAppConfigurablePolicies` | Discovered. Some orgs use `<developerName>_Plcy`, others `<developerName>_defaultPolicy`. `listMetadata` plus `readMetadata` keeps the one whose `externalClientApplication` is this app |

`readMetadata` and `listMetadata` are SOAP calls to `/services/Soap/m/<apiVersion>`. The access token is sent as `SessionHeader` and is not logged. Deploy is `POST /services/data/vXX/metadata/deployRequest` with a multipart body. The zip is built in memory and is not written to disk. Every deploy runs check-only first, then the real deploy. Deploys for one org run one at a time, because a Metadata deploy locks the org.

Generated fields are copied from the fresh read onto any file that is deployed: `orgScopedExternalApp`, `oauthLink`, and `consumerKey`. A check-only deploy of that unmodified set reports the components unchanged. Stripping those fields reports them changed and can cause Salesforce to mint a new consumer key. `consumerSecret` is never returned and is never sent. `shouldRotateConsumerKey` and `shouldRotateConsumerSecret` are forced to `false`. There is no prop that turns them on.

The org setting **Allow access to OAuth consumer secrets via Metadata API** must be enabled. Without it, global OAuth settings cannot be read or deployed, and the consumer key hash cannot be recorded. `readMetadata` returns that key in plaintext on the wire. Do not log the SOAP response, the deploy zip, or the poll body.

State stores `consumerKeySha256` and, when JWT bearer is configured, `certificateSha256` of the public certificate body. It does not store the key, the secret, or the PEM. After every apply the provider reads the app again and fails if `consumerId` (`888…`) or the key hash changed.

`developerName` and `targetOrg` are immutable. Changing either is a replace, and a replace creates a new consumer key and secret. The provider fails that plan unless `allowReplace` is `true`. `deletionPolicy` defaults to `retain`: destroy removes the resource from Alchemy state and leaves the org row. `delete` deploys destructive changes for every part, using the discovered policy full name.

`clientCredentials.runAsUsername` and pre-authorized permission sets (and profiles) must already exist. This resource does not create them. `oauth.scopes` are split, trimmed, and sorted before compare, because Salesforce stores them as a single string such as `Api, RefreshToken`.

```ts
const app = yield* Salesforce.ExternalClientApp("PartnerApp", {
  targetOrg: caller.alias,
  developerName: "PartnerApp",
  label: "Partner",
  contactEmail: "admin@example.com",
  oauth: {
    scopes: ["Api", "RefreshToken"],
    callbackUrl: "https://app.example.com/oauth/callback",
    clientCredentials: { runAsUsername },
    permittedUsers: { type: "AdminApprovedPreAuthorized", permissionSets: ["Example_Access"] },
    ipRelaxation: "Enforce",
    pkceRequired: true,
  },
});

yield* Salesforce.ExternalCredentialSecret("PartnerSecret", {
  targetOrg: caller.alias,
  externalCredential: external.developerName,
  principalName: "PartnerPrincipal",
  credentials: {
    clientId: { value: Redacted.make(clientId), encrypted: false },
    clientSecret: { value: Redacted.make(clientSecret), encrypted: true },
  },
  clientApp: { consumerKeySha256: app.consumerKeySha256, consumerId: app.consumerId },
});
```

`ExternalCredentialSecret.clientApp` is optional. When it is set, apply hashes `credentials.clientId` in memory and fails before any credential request if that hash is not `consumerKeySha256`. That is the check that a secret store such as Infisical is still the key for this app.

### `ExternalCredential`

Connect REST `/services/data/vXX.0/named-credentials/external-credentials`. Updates are PUT of the developer name. Tooling is not used: there, External Credential accepts only `FullName` and `Metadata`, and child parameters are not independently createable.

`authenticationProtocol` must be `"OAuth"` (capital A). Tooling's `"Oauth"` is rejected. Client-credentials variants:

| Variant | Where the client secret goes |
| --- | --- |
| `ClientCredentialsClientSecretBasic` | Authorization header |
| `ClientCredentialsClientSecret` | Request body |
| `ClientCredentialsJwtAssertion` | JWT client assertion |
| `JwtBearer` | JWT bearer flow |

OAuth client credentials need `{ parameterName: "AuthProviderUrl", parameterType: "AuthProviderUrl", parameterValue: "https://<my-domain>/services/oauth2/token" }`. That host is the **target** org's My Domain. `login.salesforce.com` and `test.salesforce.com` are rejected before a request is sent. A `NamedPrincipal` is required so a secret and a permission set can be attached.

Changing `targetOrg` or the developer name replaces the row (delete first). A second plan with the same props is a noop. Delete treats HTTP 404 as already gone.

`authenticationStatus` (and each principal's status) is observed, not configured. The credential is created before `ExternalCredentialSecret` binds values, so the first write often records `NotConfigured`. Binding the secret copies the live status back onto that snapshot. Later plans GET the credential and, when Salesforce now reports `Configured`, write that into state. The plan action stays **noop**. A status change does not PUT the credential. `ExternalCredentialSecret.authenticationStatus` is the status from the credential bind itself.

```ts
const external = yield* Salesforce.ExternalCredential("PartnerExternal", {
  targetOrg: caller.alias,
  developerName: "Partner_EC",
  masterLabel: "Partner",
  authenticationProtocol: "OAuth",
  authenticationProtocolVariant: "ClientCredentialsClientSecretBasic",
  parameters: [
    {
      parameterName: "AuthProviderUrl",
      parameterType: "AuthProviderUrl",
      parameterValue: tokenUrl, // `${target.instanceUrl}/services/oauth2/token`
    },
  ],
  principals: [
    { principalName: "PartnerPrincipal", principalType: "NamedPrincipal", sequenceNumber: 1 },
  ],
});
```

Developer names start with a letter, then letters, digits, or single underscores, at most 40 characters, with no trailing underscore and no double underscore.

### `NamedCredential`

Modern named credentials use `/named-credentials/named-credential-setup`. The path `/named-credentials/named-credentials` returns **404** on live orgs (confirmed on API 66 and 68). Updates are PUT. One external credential per named credential.

`calloutUrl` is the target origin. Outputs:

- `restBaseCallout` — `callout:<developerName>/services/data/v<apiVersion>`
- `graphqlCallout` — `callout:<developerName>/services/data/v<apiVersion>/graphql`

`named-credential-setup` does not read or delete legacy named credentials. Those rows are left alone.

```ts
const named = yield* Salesforce.NamedCredential("PartnerNamed", {
  targetOrg: caller.alias,
  developerName: "Partner_NC",
  masterLabel: "Partner Named Credential",
  type: "SecuredEndpoint",
  calloutUrl: target.instanceUrl,
  externalCredential: external.developerName,
  calloutOptions: {
    allowMergeFieldsInHeader: true,
    generateAuthorizationHeader: true,
  },
});
```

### `ExternalCredentialSecret`

See [Secret handling](#secret-handling) below.

```ts
yield* Salesforce.ExternalCredentialSecret("PartnerSecret", {
  targetOrg: caller.alias,
  externalCredential: external.developerName,
  principalName: "PartnerPrincipal",
  principalType: "NamedPrincipal",
  credentials: {
    clientId: { value: Redacted.make(clientId), encrypted: false },
    clientSecret: { value: Redacted.make(clientSecret), encrypted: true },
  },
});
```

On the target org, the OAuth client is an External Client App (or a Connected App) that allows the client-credentials flow, has a Run As user, and includes the `api` scope. The token URL is that org's My Domain plus `/services/oauth2/token`. Pass `clientApp` from `Salesforce.ExternalClientApp` so apply refuses to send `clientId` when its SHA-256 is not the app's `consumerKeySha256`.

Deploy without the secret first if you want. The external credential stays `NotConfigured` and the named credential still exists. Supply the credential values and deploy again to bind them. Removing the secret resource on a later deploy deletes that principal's credential.

### `ExternalCredentialPrincipalAccess`

Grants a permission set access to an external credential principal via `SetupEntityAccess`. `ParentId` is the permission set. `SetupEntityId` is the principal id (`0pu...`). The permission set must already exist. Pass `permissionSetName` (and optional `namespace`) or `permissionSetId`.

The sObject is not updateable. Changing either side deletes the old row and inserts a new one. `list` is empty because `SetupEntityAccess` also grants object, Apex, and tab access. A nuke that listed those rows would be able to delete grants this stack does not own.

```ts
yield* Salesforce.ExternalCredentialPrincipalAccess("PartnerPrincipalAccess", {
  targetOrg: caller.alias,
  permissionSetName: "Example_Access",
  externalCredential: external.developerName,
  principalName: "PartnerPrincipal",
});
```

## Secret handling

`AuthProvider` and `ExternalCredentialSecret` accept a string or `Redacted.make(value)`. Those values are held in process memory for the apply. They are **not** resource props.

`AuthProvider` stores three digests: `consumerKeySha256`, `consumerSecretSha256`, and `ecKeySha256`. The consumer key is hashed the same way an External Client App's consumer key is hashed. The consumer secret is create-only. Metadata retrieve exports `Placeholder_Value` when a secret is defined. That placeholder is not hashed, not stored, and not deployed. See [`AuthProvider`](#authprovider).

`ExternalCredentialSecret` accepts a string or `Redacted.make(value)` per credential key. Those values are held in process memory for the apply. They are **not** resource props.

Alchemy persists props. A `Redacted` value can still be written to state under a marker that keeps the plaintext, so secret values are stored in a process-local map instead of on the resource. State stores:

- `externalCredential`, `principalName`, `principalType`, `targetOrg`
- `credentialKeys` and `encryptedKeys` (names and the encrypted flag only)
- `credentialsDigest`, a SHA-256 of the names, flags, and values
- `authenticationStatus`

State does not store `clientSecret`, passwords, tokens, or any credential value. The digest detects rotation. It is not the secret and it is not reversible, but it is still material: do not publish state files.

Keys whose names match `secret`, `password`, `token`, or `session` are encrypted unless you set `encrypted` yourself. Error text is scrubbed if Salesforce echoes a value. Empty values and values that already look redacted are rejected before a request is sent.

`PUT /named-credentials/credential` replaces the map. Omitted keys are removed.

### POST when the principal has no credentials

A principal that has never had secrets still answers GET with **200**. The body is `authenticationStatus: "NotConfigured"` and `credentials: {}`, not 404. PUT against that principal fails and tells the caller to POST.

The provider treats "no stored credentials" as a create and **POSTs**. If a PUT still fails with a message such as "no existing authentication credentials" or "use the post method to create", it POSTs instead of failing the stack. A duplicate response is adopted. After the write, the provider reads the credential back and fails if Salesforce stored a different value. The failure message does not include the secret.

## Drift detection

Every resource implements `read`, so `alchemy drift` compares each org with the last deploy:

```sh
npx alchemy drift --stage prod                  # report only. Exit code 2 means drift was found
npx alchemy drift --stage prod --repair --yes   # put the org back to the deployed state
```

`--yes` answers the repair prompt, so leave it off a report-only job. A row deleted in Setup is reported as `missing` and recreated on repair. [`examples/github-actions/drift.yml`](examples/github-actions/drift.yml) runs the check nightly and opens an issue.

## CI/CD

[`examples/github-actions/`](examples/github-actions) has workflows to copy into `.github/workflows/`: plan on pull requests, deploy uat then prod on merge, a nightly drift check, and a scratch org per pull request. CI needs remote state, because each run starts on a clean machine. The workflows assume `Cloudflare.state()`. Any remote Alchemy state store works.

## Salesforce API gotchas

These showed up against live API 66 and 68 and are enforced in the provider:

- **Named credential path.** Use `named-credential-setup`. `named-credentials` (the plural collection under `/named-credentials/named-credentials`) returns 404.
- **Protocol enum.** Connect REST wants `"OAuth"`. Tooling's `"Oauth"` is a different, rejected value. Client-credentials variants are `ClientCredentialsClientSecretBasic` (header), `ClientCredentialsClientSecret` (body), `ClientCredentialsJwtAssertion`, and `JwtBearer`.
- **Credential verb.** GET of an unconfigured principal is 200 with an empty map. Create with POST. Update an existing map with PUT. PUT on a principal with no credentials fails.
- **Token host.** `AuthProviderUrl` must be `https://<my-domain>/services/oauth2/token`. `login.salesforce.com` and `test.salesforce.com` are rejected locally. Loopback `http://localhost` is allowed so tests can point at a mock.
- **Remote site body.** Tooling `RemoteProxy` create/update is `FullName` + `Metadata` only. Top-level `SiteName` / `EndpointUrl` is `FIELD_INTEGRITY_EXCEPTION`. DELETE may return 405; destroy then deactivates the row.
- **CSP.** At least one `IsApplicableTo*` directive must be true. Context `VisualForce` is spelled with a capital F.
- **Assignments and principal access** are insert/delete only. A changed user, permission set, or principal replaces the row.
- **CLI token.** `sf org display --json` often redacts `accessToken`. The provider then calls `sf org auth show-access-token --json --no-prompt`.
- **Alias isolation.** `targetOrg` does not reuse `SF_ACCESS_TOKEN` from a different org. Use `SF_ORG_CREDENTIALS` in CI when one process talks to several orgs.
- **List scope.** CSP, assignment, remote site, external credential, and named credential `list` read the **default** org only. Secret and principal-access `list` are empty. Nuke stays skipped so a mesh cannot wipe every credential in an org.
- **SOQL.** String literals are escaped, including quotes. This is not a general SOQL builder.
- **CORS object name.** Setup's "CORS Allowed Origins" is the `CorsWhitelistEntry` sObject (`UrlPattern`, `DeveloperName`, `MasterLabel`). The metadata type is `CorsWhitelistOrigin`.
- **Permission set groups** are assigned with the same `PermissionSetAssignment` sObject, using `PermissionSetGroupId` instead of `PermissionSetId`.
- **Scratch org cleanup.** Deleting the Dev Hub's `ActiveScratchOrg` row deletes the scratch org. Its `ScratchOrg` field is the 15-character org id.
- **Permission set definitions** are not created here. Tooling `PermissionSet` does not support create. Deploy the definition with `sf project deploy`, and use this provider to assign it.
- **Auth provider secret.** REST `ConsumerSecret` is create-only. Metadata retrieve returns the placeholder `Placeholder_Value`, not the secret. State stores SHA-256 digests of the consumer key, the consumer secret, and Apple `EcKey`. The placeholder is not written back.
- **External Client Apps** are Metadata API only. Enable **Allow access to OAuth consumer secrets via Metadata API** or global OAuth settings cannot be read or deployed. `readMetadata` returns the consumer key in plaintext. Do not log that response. State stores the SHA-256 only. `consumerSecret` is never read or sent. Deploys copy `consumerKey`, `oauthLink`, and `orgScopedExternalApp` from the fresh read and force both rotate flags to false.

## When to use `sf project deploy` instead

Use `sf project deploy` for metadata that belongs in a Salesforce project: Apex, LWC, objects, the permission set definition, and a trusted site whose XML should be reviewed with the rest of the source. A trusted site that ships inside the package should stay a metadata file, or the two tools will fight over the same developer name.

Use this provider when the same org configuration is applied to several orgs, each with its own credentials and Alchemy state, when `plan` should show the diff, or when destroy must remove one row. Assigning a permission set to a user is a `PermissionSetAssignment` row. `sf project deploy` does not do that.

## State

`localState()` writes one JSON file per resource under `.alchemy/state/<stack>/<stage>/`. Files hold the resource type, the props you passed, and the output attributes. They do not hold the access token. They do hold the credential digest described above. The directory is gitignored. Two stages never share a directory.

When the alias and the stage name differ, set `SF_TARGET_ORG` and still pass a stable `--stage`.

## Limitations

- The resolved token is cached for the process, per alias. A deploy does not refresh a token mid-run. Start a new command after `sf` re-authenticates.
- `list` does not enumerate every alias. Secret and principal-access `list` are empty on purpose.
- Remote-site DELETE is not in the published Tooling API. Destroy may deactivate instead of delete. The mock covers that fallback.
- Credential values exist only in process memory for the apply. A crash before the write leaves Salesforce unchanged and leaves nothing secret on disk. A crash after the write still has only the digest in state.
- This package does not deploy Apex, permission set definitions, or legacy named credentials.
- `ExternalAuthIdentityProvider` is not a resource. It is a Tooling sObject with its own Connect REST credential, separate from `AuthProvider`.
- `ScratchOrg` needs the `sf` CLI and an authorized Dev Hub, even when other resources use `SF_ORG_CREDENTIALS`. Scratch org limits are the Dev Hub's: a replacement deletes the old org before creating the new one.

## License

[MIT](LICENSE)
