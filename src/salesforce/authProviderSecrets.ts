import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import { SalesforceValidationError } from "./errors.js";
import { sha256Hex } from "./hash.js";

/**
 * Metadata API retrieve placeholder for `AuthProvider.consumerSecret`.
 *
 * The metadata docs say a defined consumer secret is exported as a placeholder,
 * not the secret. Retrieved `.authprovider` files use this exact text.
 * REST `ConsumerSecret` is create-only, so this value must never be written back.
 */
export const CONSUMER_SECRET_PLACEHOLDER = "Placeholder_Value";

/** True for the metadata placeholder and for an all-asterisk mask. */
export const isConsumerSecretPlaceholder = (value: string): boolean => {
  const trimmed = value.trim();
  return trimmed === CONSUMER_SECRET_PLACEHOLDER || /^\*+$/.test(trimmed);
};

/**
 * Process-local consumer key, consumer secret, and Apple `EcKey`.
 *
 * Alchemy persists resource props. A `Redacted` value is still written, under
 * a marker that keeps the plaintext. These values therefore never become
 * props. State stores SHA-256 digests only.
 */
export interface AuthProviderSecretMaterial {
  readonly consumerKey: string | undefined;
  readonly consumerSecret: string | undefined;
  readonly ecKey: string | undefined;
}

const secretsByLogicalId = new Map<string, AuthProviderSecretMaterial>();
const errorsByLogicalId = new Map<string, string>();

export const clearAuthProviderSecrets = (): void => {
  secretsByLogicalId.clear();
  errorsByLogicalId.clear();
};

export const rememberAuthProviderSecrets = (logicalId: string, material: AuthProviderSecretMaterial): void => {
  errorsByLogicalId.delete(logicalId);
  secretsByLogicalId.set(logicalId, material);
};

export const rememberAuthProviderSecretError = (logicalId: string, message: string): void => {
  secretsByLogicalId.delete(logicalId);
  errorsByLogicalId.set(logicalId, message);
};

export const authProviderSecretErrorFor = (logicalId: string): string | undefined => errorsByLogicalId.get(logicalId);

export const authProviderSecretsFor = (logicalId: string): AuthProviderSecretMaterial | undefined =>
  secretsByLogicalId.get(logicalId);

export const authProviderSecretDigest = (value: string | undefined): string | null =>
  value === undefined ? null : sha256Hex(value);

export const authProviderSecretValues = (material: AuthProviderSecretMaterial | undefined): ReadonlyArray<string> =>
  [material?.consumerKey, material?.consumerSecret, material?.ecKey].filter(
    (value): value is string => value !== undefined,
  );

const unwrapSecret = (
  label: string,
  value: Redacted.Redacted<string> | string,
  maxLength: number,
): Effect.Effect<string, SalesforceValidationError> => {
  const raw = Redacted.isRedacted(value) ? Redacted.value(value) : value;
  if (typeof raw !== "string") {
    return Effect.fail(
      new SalesforceValidationError({
        message:
          `${label} must be a string or a Redacted string. ` +
          "Pass Redacted.make(value) from the stack. Do not pass a Config or an object; " +
          "those can be written into Alchemy state.",
      }),
    );
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return Effect.fail(new SalesforceValidationError({ message: `${label} must not be empty.` }));
  }
  if (trimmed.length > maxLength) {
    return Effect.fail(
      new SalesforceValidationError({ message: `${label} must be at most ${maxLength} characters.` }),
    );
  }
  if (isConsumerSecretPlaceholder(trimmed)) {
    return Effect.fail(
      new SalesforceValidationError({
        message:
          `${label} is the Metadata retrieve placeholder, not the real value. ` +
          "Pass the consumer key or secret from your secret store. The placeholder is never sent.",
      }),
    );
  }
  if (trimmed.includes("REDACTED") || trimmed.includes("[redacted]") || trimmed === "<redacted>") {
    return Effect.fail(
      new SalesforceValidationError({
        message: `${label} looks redacted. Pass the real value, wrapped in Redacted.make.`,
      }),
    );
  }
  return Effect.succeed(raw);
};

export const materializeAuthProviderSecrets = (input: {
  readonly consumerKey?: Redacted.Redacted<string> | string | undefined;
  readonly consumerSecret?: Redacted.Redacted<string> | string | undefined;
  readonly ecKey?: Redacted.Redacted<string> | string | undefined;
}): Effect.Effect<AuthProviderSecretMaterial, SalesforceValidationError> =>
  Effect.gen(function* () {
    const consumerKey =
      input.consumerKey === undefined ? undefined : yield* unwrapSecret("consumerKey", input.consumerKey, 256);
    const consumerSecret =
      input.consumerSecret === undefined
        ? undefined
        : yield* unwrapSecret("consumerSecret", input.consumerSecret, 100);
    const ecKey = input.ecKey === undefined ? undefined : yield* unwrapSecret("ecKey", input.ecKey, 30);
    return { consumerKey, consumerSecret, ecKey };
  });
