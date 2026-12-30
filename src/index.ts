import { createHandler, type Env } from './handler.ts';
import { verifyJwt } from './jwt.ts';
import { callConfiguredVendors } from './vendors.ts';

export { UserRateLimiter } from './rateLimit.ts';

const handle = createHandler({
  verifyJwt,
  chat: callConfiguredVendors,
});

export default {
  fetch(req: Request, env: Env): Promise<Response> {
    return handle(req, env);
  },
};
