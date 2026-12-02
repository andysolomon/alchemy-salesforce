import type { Faults } from "./faults.js";
import type { MetadataState } from "./metadata.js";
import type { ConnectState } from "./connect-credentials.js";
import type { RecordStore, SfRecord } from "./store.js";
import type { SObjectHandler } from "./sobjects/handler.js";

export interface RecordedRequest {
  readonly method: string;
  readonly resource: string;
  readonly id?: string;
  readonly body?: unknown;
  readonly soql?: string;
  /** Pathname plus query, so tests can assert Connect REST URLs. */
  readonly path?: string;
}

export interface AuthState {
  /** Real consumer secrets, keyed by AuthProvider id. Responses never return this map. */
  readonly secrets: Map<string, string | null>;
  readback: "placeholder" | "plaintext" | "omit" | "mask";
  echoSecret: boolean;
}

/**
 * Shared mock-org state. Route modules take this instead of closing over a
 * single 2,000-line function.
 */
export interface OrgContext {
  readonly requests: RecordedRequest[];
  readonly store: RecordStore;
  readonly faults: Faults;
  readonly token: string;
  readonly orgId: string;
  readonly username: string;
  readonly seedOrganization: { Id: string; IsSandbox: boolean; TrialExpirationDate: string | null };
  readonly seedRecords: Map<string, SfRecord>;
  nextSeedId(): string;
  pageSize: number;
  readonly pages: Map<string, readonly SfRecord[]>;
  readonly metadata: MetadataState;
  readonly connect: ConnectState;
  readonly auth: AuthState;
  readonly handlers: ReadonlyMap<string, SObjectHandler>;
}
