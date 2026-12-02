import type { SObjectHandler } from "./handler.js";

/**
 * sObjects the providers only query or that tests seed.
 * Field lists are the API 68 columns those queries select.
 * REST writes are rejected with 405; an unknown name is 404 instead.
 */
const queryOnly = (name: string, idPrefix: string, fields: readonly string[]): SObjectHandler => ({
  name,
  idPrefix,
  fields,
});

export const user = queryOnly("User", "005", ["Username"]);
export const permissionSet = queryOnly("PermissionSet", "0PS", ["Name", "NamespacePrefix", "IsOwnedByProfile"]);
export const permissionSetGroup = queryOnly("PermissionSetGroup", "0PG", [
  "DeveloperName",
  "NamespacePrefix",
  "Status",
]);
export const permissionSetLicense = queryOnly("PermissionSetLicense", "0PL", ["DeveloperName", "Status"]);
export const apexClass = queryOnly("ApexClass", "01p", ["Name"]);
export const profile = queryOnly("Profile", "00e", ["Name"]);

export const activeScratchOrg: SObjectHandler = {
  name: "ActiveScratchOrg",
  idPrefix: "2SR",
  fields: ["ScratchOrg", "SignupUsername", "Status", "ExpirationDate"],
  handle(call) {
    const row = call.id === undefined ? undefined : call.ctx.store.get("ActiveScratchOrg", call.id);
    if (call.id === undefined || row === undefined) {
      return { status: 404, body: [{ message: "The requested resource does not exist", errorCode: "NOT_FOUND" }] };
    }
    if (call.method === "GET") {
      return { status: 200, body: { ...row } };
    }
    if (call.method === "DELETE") {
      call.ctx.store.remove("ActiveScratchOrg", call.id);
      return { status: 204 };
    }
    return undefined;
  },
};

/** The single Organization row DataSeed reads. Not created through REST. */
export const organization: SObjectHandler = {
  name: "Organization",
  idPrefix: "00D",
  fields: ["IsSandbox", "TrialExpirationDate"],
  rows: (ctx) => [{ ...ctx.seedOrganization }],
};

/**
 * Standard objects DataSeed inserts. Allowlists are the createable API 68
 * columns those recipes use, plus custom `__c` fields.
 */
const standard = (name: string, idPrefix: string, fields: readonly string[]): SObjectHandler => ({
  name,
  idPrefix,
  fields,
  allowCustomFields: true,
  handle(call) {
    if (call.method !== "POST" || call.body === undefined) {
      return undefined;
    }
    const id = call.ctx.store.nextId(idPrefix);
    const fieldsToStore: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(call.body)) {
      if (key !== "attributes") {
        fieldsToStore[key] = value;
      }
    }
    call.ctx.store.seed(name, id, fieldsToStore);
    return { status: 201, body: { id, success: true, errors: [] } };
  },
});

export const account = standard("Account", "001", [
  "Name",
  "ParentId",
  "AccountNumber",
  "Site",
  "Type",
  "Industry",
  "AnnualRevenue",
  "Phone",
  "Fax",
  "Website",
  "Description",
  "BillingStreet",
  "BillingCity",
  "BillingState",
  "BillingPostalCode",
  "BillingCountry",
  "ShippingStreet",
  "ShippingCity",
  "ShippingState",
  "ShippingPostalCode",
  "ShippingCountry",
  "OwnerId",
  "NumberOfEmployees",
]);

export const contact = standard("Contact", "003", [
  "AccountId",
  "LastName",
  "FirstName",
  "Salutation",
  "Email",
  "Phone",
  "Title",
  "Department",
  "Birthdate",
  "Description",
  "OwnerId",
  "MailingStreet",
  "MailingCity",
  "MailingState",
  "MailingPostalCode",
  "MailingCountry",
]);

export const opportunity = standard("Opportunity", "006", [
  "Name",
  "AccountId",
  "StageName",
  "CloseDate",
  "Amount",
  "Probability",
  "Type",
  "LeadSource",
  "Description",
  "OwnerId",
  "NextStep",
]);
