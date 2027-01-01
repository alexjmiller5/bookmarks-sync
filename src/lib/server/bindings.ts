// Specs mock this module: vi.mock cannot intercept `cloudflare:workers`, which
// the adapter resolves to its own dev stub.
export { env } from 'cloudflare:workers';
