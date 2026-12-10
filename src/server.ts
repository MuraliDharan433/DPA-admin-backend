import { createServer } from 'http';
import { Server } from 'socket.io';
import { createApp } from './app';
import { connectDatabase } from './config/database';
import { env } from './config/env';
import { logger } from './utils/logger';
import { findRoleByName } from './features/role';
import { createOwnerIfNotExists } from './features/user';
import { RoleName } from './constants/roles.constant';
import { setIo } from './sockets/io';
import { registerNotificationsGateway } from './sockets/notifications.gateway';

async function bootstrap() {
  if (env.nodeEnv === 'production') {
    const insecure = [
      env.jwt.accessSecret === 'dev_access_secret',
      env.jwt.refreshSecret === 'dev_refresh_secret',
      env.cookieSecret === 'dev_cookie_secret',
    ].some(Boolean);
    if (insecure) throw new Error('Refusing to start: JWT/cookie secrets are still the dev defaults');
  }

  await connectDatabase();

  // Render never runs `npm run seed`, so apply the Owner account from env on every start:
  // creates it if missing, and resets its password only when RESET_PASSWORD=true.
  const ownerRole = await findRoleByName(RoleName.OWNER);
  if (ownerRole) {
    await createOwnerIfNotExists({
      firstName: env.seed.ownerFirstName,
      lastName: env.seed.ownerLastName,
      email: env.seed.ownerEmail,
      mobile: env.seed.ownerMobile,
      password: env.seed.ownerPassword,
      roleId: ownerRole._id as any,
      resetPassword: env.seed.resetPassword,
    });
    logger.log(`Owner account ensured (${env.seed.ownerEmail})${env.seed.resetPassword ? ' - password reset applied' : ''}`);
  } else {
    logger.warn('Owner role not found - run `npm run seed` once against this database');
  }

  const app = createApp();
  const httpServer = createServer(app);

  const allowedOrigins = [env.cors.frontendUrl, ...env.cors.publicWebsiteUrls].filter(Boolean);
  const io = new Server(httpServer, {
    cors: { origin: allowedOrigins, credentials: true },
  });
  setIo(io);
  registerNotificationsGateway(io);

  httpServer.listen(env.port, () => {
    logger.log(`Institute Management API running on http://localhost:${env.port}/${env.apiPrefix}`);
  });
}

bootstrap().catch((err) => {
  logger.error('Failed to start server', err);
  process.exit(1);
});
