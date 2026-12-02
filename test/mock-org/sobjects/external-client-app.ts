import type { SObjectHandler } from "./handler.js";

/** API 68 `ExternalClientApplication` columns the provider queries. Writes go through metadata. */
export const externalClientApplication: SObjectHandler = {
  name: "ExternalClientApplication",
  idPrefix: "0xI",
  fields: ["DeveloperName", "MasterLabel", "ContactEmail", "Description"],
  rows(ctx) {
    return [...ctx.metadata.clientApps.values()].map((app) => {
      const component = ctx.metadata.components.get(`ExternalClientApplication\0${app.developerName}`);
      return {
        Id: app.id,
        DeveloperName: app.developerName,
        MasterLabel: component?.fields.label ?? app.developerName,
        ContactEmail: component?.fields.contactEmail ?? null,
        Description: component?.fields.description ?? null,
      };
    });
  },
};
