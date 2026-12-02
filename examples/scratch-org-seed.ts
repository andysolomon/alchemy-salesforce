import { localState, Stack, Stage } from "alchemy";
import * as Effect from "effect/Effect";
import * as Salesforce from "alchemy-salesforce";

export default Stack(
  "SeededPreview",
  { providers: Salesforce.providers(), state: localState() },
  Effect.gen(function* () {
    const scratch = yield* Salesforce.ScratchOrg("Scratch", {
      alias: yield* Stage,
      devHub: "devhub",
      edition: "developer",
      durationDays: 3,
    });
    return yield* Salesforce.DataSeed("PreviewData", {
      targetOrg: scratch.alias,
      orgId: scratch.orgId,
      seed: 42,
      recipe: {
        customer: {
          object: "Account",
          fields: { Name: "Preview Manufacturing" },
        },
        people: {
          object: "Contact",
          count: 3,
          fields: ({ faker }) => ({
            LastName: faker.person.lastName(),
            AccountId: Salesforce.seedRef("customer"),
          }),
        },
        renewal: {
          object: "Opportunity",
          fields: {
            Name: "Preview renewal",
            StageName: "Prospecting",
            CloseDate: "2028-01-31",
            AccountId: Salesforce.seedRef("customer"),
          },
        },
      },
    });
  }),
);
