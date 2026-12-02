import { localState, Stack, Stage } from "alchemy";
import * as Effect from "effect/Effect";
import * as Salesforce from "alchemy-salesforce";

/**
 * A scratch org plus a small set of Accounts, Contacts, and Opportunities.
 *
 * The recipe is generic. It has no real org id, username, client id, or
 * secret. `seed` makes `@faker-js/faker` repeat the same values. DataSeed
 * refuses to write unless the target is a scratch org.
 *
 *   sf org login web --alias devhub --set-default-dev-hub
 *   npx alchemy deploy --config alchemy-salesforce/examples/scratch-org-seed.ts --stage pr-42 --yes
 *   npx alchemy destroy --config alchemy-salesforce/examples/scratch-org-seed.ts --stage pr-42 --yes
 */
export default Stack(
  "SalesforceScratchSeed",
  {
    providers: Salesforce.providers(),
    state: localState(),
  },
  Effect.gen(function* () {
    const stage = yield* Stage;
    const scratch = yield* Salesforce.ScratchOrg("Scratch", {
      alias: stage,
      devHub: "devhub",
      edition: "developer",
      durationDays: 1,
    });

    const seeded = yield* Salesforce.DataSeed("Sample", {
      targetOrg: scratch,
      seed: 20261202,
      recipe: {
        Account: {
          count: 5,
          fields: {
            Name: Salesforce.fake("company.name"),
            BillingCity: Salesforce.fake("location.city"),
          },
        },
        Contact: {
          count: 5,
          fields: {
            FirstName: Salesforce.fake("person.firstName"),
            LastName: Salesforce.fake("person.lastName"),
            Email: Salesforce.fake("internet.email"),
            AccountId: Salesforce.ref("Account"),
          },
        },
        Opportunity: {
          count: 5,
          fields: {
            Name: Salesforce.fake("commerce.productName"),
            StageName: "Prospecting",
            CloseDate: Salesforce.fake("date.soon", { days: 30 }),
            AccountId: Salesforce.ref("Account"),
          },
        },
      },
    });

    return {
      alias: scratch.alias,
      orgId: scratch.orgId,
      counts: seeded.counts,
    };
  }),
);
