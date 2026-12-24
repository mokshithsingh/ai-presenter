import * as oidc from 'openid-client';
import { normaliseEmail } from './config.js';
import { PublicError } from './security.js';

export const CALLBACK_PATH = '/api/auth/google/callback';

/** Sign in with Google: authorization code flow with PKCE, state and nonce. */
export function createGoogle(config) {
  if (!config.google) return null;
  const { clientId, clientSecret, issuer } = config.google;
  const redirectUri = config.origin + CALLBACK_PATH;

  let discovered;
  function discover() {
    const url = new URL(issuer);
    // Plain http is only ever used by the tests, which run their own stand-in for Google.
    const options = url.protocol === 'http:' ? { execute: [oidc.allowInsecureRequests] } : undefined;
    discovered ??= oidc.discovery(url, clientId, clientSecret, undefined, options).catch((err) => {
      discovered = undefined; // so that the next sign-in tries again
      throw err;
    });
    return discovered;
  }

  return {
    async begin() {
      const provider = await discover();
      const checks = {
        state: oidc.randomState(),
        nonce: oidc.randomNonce(),
        verifier: oidc.randomPKCECodeVerifier(),
      };
      const url = oidc.buildAuthorizationUrl(provider, {
        redirect_uri: redirectUri,
        scope: 'openid email profile',
        state: checks.state,
        nonce: checks.nonce,
        code_challenge: await oidc.calculatePKCECodeChallenge(checks.verifier),
        code_challenge_method: 'S256',
        prompt: 'select_account',
      });
      return { url: url.href, checks };
    },

    async finish(query, checks) {
      const provider = await discover();
      const tokens = await oidc.authorizationCodeGrant(provider, new URL(redirectUri + query), {
        expectedState: checks.state,
        expectedNonce: checks.nonce,
        pkceCodeVerifier: checks.verifier,
        idTokenExpected: true,
      });
      const claims = tokens.claims();
      if (claims.email_verified !== true || !claims.email) {
        throw new PublicError(403, 'google_unverified', 'Google hasn’t confirmed this email address.');
      }
      return { email: normaliseEmail(claims.email), name: claims.name, googleSub: claims.sub };
    },
  };
}
