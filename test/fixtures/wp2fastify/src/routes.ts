// Every path this server registers, named once, as some agent-built Fastify apps do.
export const AUTH_ROUTES = {
  login: '/api/auth/login',
  logout: '/api/auth/logout',
  me: '/api/auth/me',
} as const;

export const SERVICE_ROUTES = {
  catalog: '/api/catalog',
  attachment: '/api/attachments/:id',
} as const;
