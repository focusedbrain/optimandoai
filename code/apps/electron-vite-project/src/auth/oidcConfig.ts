/**
 * OIDC Configuration for Keycloak Authentication
 *
 * Issuer and client id come from the deployment endpoints (env WRDESK_OIDC_ISSUER /
 * WRDESK_OIDC_CLIENT_ID, or deployment-endpoints.json in userData), defaulting to the
 * production Keycloak. Read lazily so the settings file is consulted after app start.
 */
import { getDeploymentEndpoints } from '../../electron/main/config/deploymentEndpoints';

export const oidc = {
  get issuer(): string {
    return getDeploymentEndpoints().oidcIssuer;
  },
  get clientId(): string {
    return getDeploymentEndpoints().oidcClientId;
  },
  // offline_access scope enables Refresh Token issuance
  scopes: 'openid profile email offline_access',
} as const;
