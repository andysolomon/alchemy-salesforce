import * as Test from "@alchemy.run/test/Vitest";
import * as Effect from "effect/Effect";
import { afterAll, beforeAll, beforeEach, expect } from "vitest";
import * as Salesforce from "../src/salesforce/index.js";
import { bindMockOrg } from "./harness.js";
import type { MockOrg } from "./mock-org.js";

const { test } = Test.make({ providers: Salesforce.providers() });

let org: MockOrg;

beforeAll(async () => {
  org = await bindMockOrg();
});

afterAll(async () => {
  await org.close();
});

beforeEach(() => {
  org.reset();
});

const metaXml = (type: string) =>
  `<?xml version="1.0" encoding="UTF-8"?>\n<${type} xmlns="http://soap.sforce.com/2006/04/metadata">\n    <apiVersion>68.0</apiVersion>\n    <status>Active</status>\n</${type}>\n`;

const deployPosts = () =>
  org.requests.filter((r) => r.method === "POST" && r.resource === "deployRequest");

test.provider(
  "deploys raw MetadataPackage files (ApexClass, LWC, StaticResource), skips unchanged deploys, removes dropped members, and deletes on destroy",
  (stack) =>
    Effect.gen(function* () {
      const deployPkg = (body: string, includeStatic = true) =>
        stack.deploy(
          Effect.gen(function* () {
            const members: Array<Salesforce.DestructiveMember> = [
              { type: "ApexClass", fullName: "HelloService" },
              ...(includeStatic ? [{ type: "StaticResource", fullName: "appRuntime" }] : []),
            ];
            const files: Array<Salesforce.PackageFileEntry> = [
              { path: "classes/HelloService.cls", content: body },
              { path: "classes/HelloService.cls-meta.xml", content: metaXml("ApexClass") },
              ...(includeStatic
                ? [
                    { path: "staticresources/appRuntime.resource", content: "console.log('hi');" },
                    {
                      path: "staticresources/appRuntime.resource-meta.xml",
                      content:
                        `<?xml version="1.0" encoding="UTF-8"?>\n<StaticResource xmlns="http://soap.sforce.com/2006/04/metadata">\n    <cacheControl>Public</cacheControl>\n    <contentType>application/javascript</contentType>\n</StaticResource>\n`,
                    },
                  ]
                : []),
            ];

            return yield* Salesforce.MetadataPackage("AppPkg", {
              members,
              files,
              deletionPolicy: "delete",
            });
          }),
        );

      const v1 = yield* deployPkg("public class HelloService { public static String hi() { return 'v1'; } }");
      expect(v1.fileCount).toBe(4);
      expect(v1.members).toEqual([
        { type: "ApexClass", fullName: "HelloService" },
        { type: "StaticResource", fullName: "appRuntime" },
      ]);
      expect(deployPosts()).toHaveLength(2);

      // Unchanged re-deploy is a zero-deploy noop
      const v1Again = yield* deployPkg("public class HelloService { public static String hi() { return 'v1'; } }");
      expect(v1Again.packageHash).toBe(v1.packageHash);
      expect(deployPosts()).toHaveLength(2);

      // Dropping StaticResource includes it in destructiveChanges.xml on update
      const v2 = yield* deployPkg("public class HelloService { public static String hi() { return 'v2'; } }", false);
      expect(v2.packageHash).not.toBe(v1.packageHash);
      expect(deployPosts()).toHaveLength(4);
      const updateBody = deployPosts().at(-1)!.body as {
        readonly destructive: ReadonlyArray<Salesforce.DestructiveMember>;
      };
      expect(updateBody.destructive).toEqual([{ type: "StaticResource", fullName: "appRuntime" }]);

      // Destroy sends destructiveChanges.xml for remaining members
      yield* stack.destroy();
      const deleteBody = deployPosts().at(-1)!.body as {
        readonly destructive: ReadonlyArray<Salesforce.DestructiveMember>;
      };
      expect(deleteBody.destructive).toEqual([{ type: "ApexClass", fullName: "HelloService" }]);
    }),
);
