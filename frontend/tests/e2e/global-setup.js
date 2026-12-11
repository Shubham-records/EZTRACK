// Runs once before the suite: creates the shared gym owner used by read-mostly specs,
// fetches a superadmin token, and clears platform maintenance state left by earlier runs.
const { request } = require('@playwright/test');
const {
  API_URL,
  SA_PASSWORD,
  INACTIVE_MAINTENANCE,
  createOwner,
  superadminToken,
  putMaintenance,
  writeState,
} = require('./helpers');

module.exports = async () => {
  const api = await request.newContext({ baseURL: API_URL });
  try {
    const shared = await createOwner(api, 'shared');
    const saToken = await superadminToken(api, SA_PASSWORD);
    await putMaintenance(api, saToken, INACTIVE_MAINTENANCE);
    writeState({ shared, saToken, createdAt: new Date().toISOString() });
  } finally {
    await api.dispose();
  }
};
