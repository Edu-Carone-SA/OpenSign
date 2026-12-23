import axios from 'axios';
import dotenv from 'dotenv';
dotenv.config({ quiet: true });
const getSsoApiUrl = () => {
  return process.env.SSO_API_URL || 'https://sso.opensignlabs.com/api';
};
// [ATLAS] allow a direct OIDC userinfo endpoint (e.g. Authentik) whose path
// differs from the OpenSignLabs SaaS "/oauth/userinfo" convention.
const getSsoUserinfoUrl = () => {
  return process.env.SSO_USERINFO_URL || getSsoApiUrl() + '/oauth/userinfo';
};
export const SSOAuth = {
  // Returns a promise that fulfills if this user mail is valid.
  validateAuthData: async authData => {
    try {
      const userinfoUrl = getSsoUserinfoUrl();
      if (!userinfoUrl) {
        throw new Error('SSO is disabled for this deployment.');
      }
      const response = await axios.get(userinfoUrl, {
        headers: {
          Authorization: `Bearer ${authData.access_token}`,
        },
      });
      if (
        response.data &&
        // [ATLAS] Authentik's userinfo carries the subject in "sub"
        // (sub_mode=user_email) instead of Jackson's "id".
        (response.data.id || response.data.sub) &&
        response.data.email?.toLowerCase()?.replace(/\s/g, '') === authData.id
      ) {
        return;
      }
      throw new Parse.Error(Parse.Error.OBJECT_NOT_FOUND, 'SSO auth is invalid for this user.');
    } catch (error) {
      console.log('error in sso adapter', error?.response);
      throw new Parse.Error(Parse.Error.OBJECT_NOT_FOUND, 'SSO auth is invalid for this user.');
    }
  },

  // Returns a promise that fulfills if this app id is valid.
  validateAppId: () => {
    return Promise.resolve();
  },
};
