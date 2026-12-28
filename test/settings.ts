// What the tests give the server beside wrangler.jsonc's settings, on Workers and on Node alike.
export const SETTINGS = {
  EVE_CLIENT_ID: "test-client",
  ADMIN_TOKEN: "test-admin-token-do-not-use",
  API_HOST: "api.test",
  IMAGE_HOST: "img.test",
  // Small enough for a test to reach.
  MAX_IMAGE_BYTES: "4096",
  MAX_STORED_BYTES: "10240",
  MAX_UPLOADS_PER_DAY: "12",
  MAX_COMMENTS_PER_DAY: "6",
  MAX_DOCUMENTS_PER_DAY: "6",
  MAX_EDITS_PER_DAY: "6",
  MAX_REPORTS_PER_DAY: "4",
  MAX_REACTIONS_PER_DAY: "24",
  MAX_CHAT_LENGTH: "200",
  MAX_CHAT_PER_MINUTE: "15",
  MAX_CHAT_PER_DAY: "20",
  MAX_CHAT_IMAGES_PER_DAY: "4",
  MAX_CHAT_STORED_BYTES: "1000",
  MAX_RELAY_BYTES_PER_DAY: "300000",
};
