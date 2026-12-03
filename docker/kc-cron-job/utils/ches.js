import url from 'url';
import axios from 'axios';
import { sanitizeError } from '../helpers.js';

const fetchChesToken = async (username, password) => {
  const params = new url.URLSearchParams({ grant_type: 'client_credentials' });
  try {
    const payload = await axios.post(process.env.CHES_TOKEN_ENDPOINT, params.toString(), {
      headers: {
        'Accept-Encoding': 'application/json'
      },
      auth: {
        username,
        password
      }
    });

    const { access_token: accessToken } = payload.data;
    return [accessToken, null];
  } catch (err) {
    console.error(sanitizeError(err), 'fetchChesToken failed');
    return [null, err];
  }
};

export const sendEmail = async ({ from = 'bcgov.sso@gov.bc.ca', to, cc, body, ...rest }) => {
  const chesAPIEndpoint = process.env.CHES_API_ENDPOINT || 'https://ches.api.gov.bc.ca/api/v1/email';
  const [accessToken, error] = await fetchChesToken(process.env.CHES_USERNAME, process.env.CHES_PASSWORD);
  if (error) throw Error(error);

  const reqPayload = {
    // see https://ches.nrs.gov.bc.ca/api/v1/docs#operation/postEmail for options
    bodyType: 'html',
    body,
    encoding: 'utf-8',
    from,
    priority: 'normal',
    subject: 'CHES Email Message',
    to,
    cc,
    ...rest
  };

  const reqOptions = {
    headers: { Authorization: `Bearer ${accessToken}` }
  };

  return axios.post(chesAPIEndpoint, reqPayload, reqOptions);
};
