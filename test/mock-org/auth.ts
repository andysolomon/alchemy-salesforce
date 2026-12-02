import { apiError, type ApiResult } from "./http.js";

/** Bearer check for REST. SOAP uses the session id in the body instead. */
export const isAuthorized = (authorization: string | undefined, token: string): boolean =>
  authorization === `Bearer ${token}`;

export const unauthorized = (): ApiResult => apiError(401, "INVALID_SESSION_ID", "Session expired or invalid");

export const userInfo = (orgId: string, username: string): { organization_id: string; preferred_username: string } => ({
  organization_id: orgId,
  preferred_username: username,
});
