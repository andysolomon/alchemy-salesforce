import { Resource, type Resource as ResourceInstance } from "alchemy";
import { isResolved } from "alchemy/Diff";
import * as Provider from "alchemy/Provider";
import * as Effect from "effect/Effect";
import { connectionFor, targetOrgChanged } from "./connection.js";
import { SalesforceValidationError } from "./errors.js";
import { sha256Hex } from "./hash.js";
import {
  deployPackageFiles,
  listMetadata,
  type DestructiveMember,
  type PackageFileEntry,
} from "./metadata.js";

export type MetadataPackageDeletionPolicy = "retain" | "delete";

export interface MetadataPackageProps {
  readonly targetOrg?: string;
  /** Package manifest entries written to `package.xml`. */
  readonly members: ReadonlyArray<DestructiveMember>;
  /** Raw Metadata API package files (e.g. `classes/Foo.cls`, `classes/Foo.cls-meta.xml`, `lwc/...`). */
  readonly files: ReadonlyArray<PackageFileEntry>;
  /** Optional Apex test level for deploy. Defaults to `"NoTestRun"`. */
  readonly testLevel?: "NoTestRun" | "RunSpecifiedTests" | "RunLocalTests";
  /** Test class names when `testLevel` is `"RunSpecifiedTests"`. */
  readonly runTests?: ReadonlyArray<string>;
  /** `"retain"` (default) drops state on destroy; `"delete"` deploys `destructiveChanges.xml`. */
  readonly deletionPolicy?: MetadataPackageDeletionPolicy;
  /** Optional Metadata API version override. Defaults to the target org's `apiVersion`. */
  readonly apiVersion?: string;
}

export interface MetadataPackageAttributes {
  readonly packageHash: string;
  readonly apiVersion: string;
  readonly deployId: string;
  readonly members: ReadonlyArray<DestructiveMember>;
  readonly fileCount: number;
}

export type MetadataPackage = ResourceInstance<
  "Salesforce.MetadataPackage",
  MetadataPackageProps,
  MetadataPackageAttributes
>;

export const MetadataPackage = Resource<MetadataPackage>("Salesforce.MetadataPackage");

const memberKey = (member: DestructiveMember): string => `${member.type}\0${member.fullName}`;

const normalizeMembers = (members: ReadonlyArray<DestructiveMember>): ReadonlyArray<DestructiveMember> => {
  const unique = new Map<string, DestructiveMember>();
  for (const member of members) {
    unique.set(memberKey(member), { type: member.type, fullName: member.fullName });
  }
  return [...unique.values()].sort((a, b) => memberKey(a).localeCompare(memberKey(b)));
};

const hashPackage = (
  props: MetadataPackageProps,
  apiVersion: string,
): string => {
  const sortedFiles = [...props.files].sort((a, b) => a.path.localeCompare(b.path));
  const sortedMembers = normalizeMembers(props.members);
  const filePart = sortedFiles
    .map((f) => {
      const content =
        typeof f.content === "string" ? f.content : Buffer.from(f.content).toString("base64");
      return `${f.path}\0${content}`;
    })
    .join("\0\0");
  const memberPart = sortedMembers.map(memberKey).join("\0");
  return sha256Hex(`${apiVersion}\0${memberPart}\0\0${filePart}`);
};

export const MetadataPackageProvider = Provider.succeed(
  MetadataPackage,
  MetadataPackage.Provider.of({
    list: () => Effect.succeed([]),
    nuke: { skip: true },

    diff: ({ olds, news }) =>
      Effect.sync(() => {
        if (!olds || !isResolved(news)) return;
        if (targetOrgChanged(olds.targetOrg, news.targetOrg)) {
          return { action: "replace" as const };
        }
        const oldHash = hashPackage(olds, olds.apiVersion ?? "68.0");
        const newHash = hashPackage(news, news.apiVersion ?? "68.0");
        if (
          oldHash !== newHash ||
          (olds.testLevel ?? "NoTestRun") !== (news.testLevel ?? "NoTestRun") ||
          JSON.stringify(olds.runTests ?? []) !== JSON.stringify(news.runTests ?? []) ||
          (olds.deletionPolicy ?? "retain") !== (news.deletionPolicy ?? "retain")
        ) {
          return { action: "update" as const };
        }
      }),

    read: ({ olds, output }) =>
      Effect.gen(function* () {
        if (!output) return undefined;
        const connection = yield* connectionFor(olds?.targetOrg);
        if (output.members.length === 0) return output;

        const typesToCheck = [...new Set(output.members.map((m) => m.type))];
        const presentKeys = new Set<string>();
        for (const metaType of typesToCheck) {
          const listed = yield* listMetadata(connection, metaType);
          for (const item of listed) {
            presentKeys.add(`${metaType}\0${item.fullName}`);
          }
        }

        for (const member of output.members) {
          if (!presentKeys.has(memberKey(member))) {
            return undefined;
          }
        }
        return output;
      }),

    reconcile: ({ olds, news, output }) =>
      Effect.gen(function* () {
        const connection = yield* connectionFor(news.targetOrg);
        const apiVersion = news.apiVersion ?? connection.apiVersion;
        const members = normalizeMembers(news.members);

        if (news.files.length === 0) {
          return yield* Effect.fail(
            new SalesforceValidationError({
              message: "MetadataPackage requires at least one deployable file.",
            }),
          );
        }

        const packageHash = hashPackage(news, apiVersion);
        const nextKeys = new Set(members.map(memberKey));
        const removed = output
          ? output.members.filter((m) => !nextKeys.has(memberKey(m)))
          : [];

        if (
          output &&
          olds &&
          !targetOrgChanged(olds.targetOrg, news.targetOrg) &&
          output.packageHash === packageHash &&
          removed.length === 0 &&
          (olds.testLevel ?? "NoTestRun") === (news.testLevel ?? "NoTestRun") &&
          JSON.stringify(olds.runTests ?? []) === JSON.stringify(news.runTests ?? [])
        ) {
          return output;
        }

        const { deploy } = yield* deployPackageFiles(connection, {
          members,
          files: news.files,
          ...(removed.length > 0 ? { destructive: removed } : {}),
          ...(news.testLevel ? { testLevel: news.testLevel } : {}),
          ...(news.runTests ? { runTests: news.runTests } : {}),
        });

        return {
          packageHash,
          apiVersion,
          deployId: deploy.id,
          members,
          fileCount: news.files.length,
        };
      }),

    delete: ({ olds, output }) =>
      Effect.gen(function* () {
        if ((olds.deletionPolicy ?? "retain") !== "delete") {
          return;
        }
        if (output.members.length === 0) return;
        const connection = yield* connectionFor(olds.targetOrg);
        yield* deployPackageFiles(connection, { destructive: output.members });
      }),
  }),
);
