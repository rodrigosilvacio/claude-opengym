/* The settings of this instance. Nothing secret goes in here: it is committed and public.
 * Secrets (OIDC_CLIENT_SECRET, …) are set on the Supabase project as OPENGYM_<NAME>, and any name set
 * there wins over the value below. Every name is documented in docs/SELF_HOSTING.md. */
export default {
  // Where the app is published. RP_ID is what passkeys are tied to: changing it later makes the
  // passkeys already made stop working.
  ORIGIN: 'https://rodrigosilvacio.github.io',
  RP_ID: 'rodrigosilvacio.github.io',
  RP_NAME: 'openGym',
  BASE_PATH: '/claude-opengym',

  DEFAULT_LANG: 'pt-BR',
  FIRST_USER_ADMIN: '1',      // the first profile made runs the instance
  PASSWORD_LOGIN: '1',
  ALLOW_GUEST: '1',
  INVITE_ONLY: '0',
  TRAINERS: '1',
  LIBRARY: 'on',
  INTEGRATIONS: 'webhook',
  API_TOKENS: 'on',
  MCP: 'on',
  MEDIA_VIDEO_MAX_MB: '45',   // Supabase's free plan takes files up to 50 MB
  VAPID_SUBJECT: 'https://github.com/rodrigosilvacio/claude-opengym',
};
