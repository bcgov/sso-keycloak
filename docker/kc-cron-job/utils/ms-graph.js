import { decode } from 'jsonwebtoken';
import { ConfidentialClientApplication } from '@azure/msal-node';
import axios from 'axios';
import { sanitizeError } from '../helpers.js';

const MS_GRAPH_URL = 'https://graph.microsoft.com';
export const MS_GRAPH_IDIR_GUID_ATTRIBUTE = 'onPremisesExtensionAttributes/extensionAttribute12';

let devMsalInstance = new ConfidentialClientApplication({
  auth: {
    authority: process.env.MS_GRAPH_API_AUTHORITY_DEV || '',
    clientId: process.env.MS_GRAPH_API_CLIENT_ID_DEV || '',
    clientSecret: process.env.MS_GRAPH_API_CLIENT_SECRET_DEV || ''
  }
});

let testMsalInstance = new ConfidentialClientApplication({
  auth: {
    authority: process.env.MS_GRAPH_API_AUTHORITY_TEST || '',
    clientId: process.env.MS_GRAPH_API_CLIENT_ID_TEST || '',
    clientSecret: process.env.MS_GRAPH_API_CLIENT_SECRET_TEST || ''
  }
});

let prodMsalInstance = new ConfidentialClientApplication({
  auth: {
    authority: process.env.MS_GRAPH_API_AUTHORITY_PROD || '',
    clientId: process.env.MS_GRAPH_API_CLIENT_ID_PROD || '',
    clientSecret: process.env.MS_GRAPH_API_CLIENT_SECRET_PROD || ''
  }
});

let msTokenCache = {
  dev: { token: '', decoded: null },
  test: { token: '', decoded: null },
  prod: { token: '', decoded: null }
};

/**
 * @param {string} env - Environment name (e.g. 'dev', 'test', 'prod')
 * @returns {Promise<string>} - Returns the access token for the specified environment
 */
async function getAzureAccessToken(env) {
  if (!msTokenCache[env]) {
    throw new Error(`Invalid environment: ${env}`);
  }
  try {
    const currentTime = Math.floor(Date.now() / 1000);
    if (msTokenCache[env].decoded && msTokenCache[env].decoded?.exp > currentTime) {
      return msTokenCache[env].token;
    }
    const request = { scopes: [`${MS_GRAPH_URL}/.default`] };

    let msalInstance;
    if (env === 'dev') {
      msalInstance = devMsalInstance;
    } else if (env === 'test') {
      msalInstance = testMsalInstance;
    } else {
      msalInstance = prodMsalInstance;
    }

    const response = await msalInstance.acquireTokenByClientCredential(request);
    msTokenCache[env].token = response.accessToken;
    msTokenCache[env].decoded = decode(response.accessToken);
    return response.accessToken;
  } catch (error) {
    console.error(sanitizeError(error));
    throw new Error('Error acquiring access token', { cause: error });
  }
}

/**
 * @param {string} property - The property to filter by in the MS Graph API (e.g. 'onPremisesExtensionAttributes/extensionAttribute12')
 * @param {string} matchKey - The value to match against the specified property
 * @param {string} env - Environment name (e.g. 'dev', 'test', 'prod')
 * @returns {Promise<string>} - Returns 'exists' if the user exists, 'notexists' if the user does not exist, or 'error' if there was an error
 */
export async function checkUserExistsAtEntra({ property = MS_GRAPH_IDIR_GUID_ATTRIBUTE, matchKey = '', env }) {
  try {
    const accessToken = await getAzureAccessToken(env);
    const options = {
      headers: {
        Authorization: `Bearer ${accessToken}`,
        ConsistencyLevel: 'eventual'
      }
    };

    const url = `${MS_GRAPH_URL}/v1.0/users?$filter=${property} eq '${matchKey}'&$count=true`;
    const result = await axios.get(url, options);
    if (result.data?.value?.length === 0) {
      return 'notexists';
    }
    if (result.data?.value?.length > 0) {
      return 'exists';
    }
    console.error(`unexpected response from ms graph:  ${JSON.stringify(result)}`);
    return 'error';
  } catch (error) {
    console.error(sanitizeError(error));
    throw new Error(error?.message || String(error), { cause: error });
  }
}
