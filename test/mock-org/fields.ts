/** Salesforce-shaped message for a field that is not on the sObject. */
export const unknownFieldMessage = (sobject: string, field: string): string =>
  `No such column '${field}' on sobject of type ${sobject}`;

const CUSTOM_FIELD = /^[A-Za-z][A-Za-z0-9_]*__c$/;

/**
 * First key of `body` that is not in the allowlist.
 * `attributes` is the sObject Collections type marker, not a column.
 * Custom fields (`__c`) are accepted only when the handler says so.
 */
export const firstUnknownField = (
  allow: readonly string[],
  body: Record<string, unknown>,
  allowCustomFields: boolean,
): string | undefined => {
  const allowed = new Set(allow);
  for (const key of Object.keys(body)) {
    if (key === "attributes") {
      continue;
    }
    if (allowed.has(key)) {
      continue;
    }
    if (allowCustomFields && CUSTOM_FIELD.test(key)) {
      continue;
    }
    return key;
  }
  return undefined;
};
