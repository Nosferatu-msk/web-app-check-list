import 'dotenv/config';
import 'express-async-errors';
import express from 'express';
import cors from 'cors';
import path from 'path';

import authRoutes from './routes/auth.js';
import adminRoutes from './routes/admin.js';
import visitRoutes from './routes/visits.js';
import photoRoutes from './routes/photos.js';
import refRoutes from './routes/refs.js';
import reportRoutes from './routes/reports.js';
import importRoutes from './routes/import.js';
import proposalRoutes from './routes/proposals.js';
import notificationRoutes from './routes/notifications.js';
import profileRoutes from './routes/profile.js';
import requestRoutes from './routes/requests.js';
import systemWebhookRoutes from './routes/system-webhook.js';
import mtrRoutes from './routes/mtr.js';
import contractRoutes from './routes/contracts.js';
import syncRoutes from './routes/sync.js';
import analyticsRoutes from './routes/analytics.js';
import { startCronJobs } from './services/cron.js';
import { apiVersionMiddleware, getApiVersion } from './middleware/apiVersion.js';
import { maintenanceMiddleware } from './middleware/maintenance.js';

const app = express();
const PORT = parseInt(process.env.PORT || '3001');

app.set('trust proxy', 1);
app.use(cors({ origin: process.env.CLIENT_URL || 'http://localhost:5173', credentials: true }));
app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ extended: true }));

// API versioning middleware
app.use(apiVersionMiddleware);

// Maintenance mode middleware (blocks non-admin users when MAINTENANCE_MODE=true)
app.use(maintenanceMiddleware);

// Static files for uploads
app.use('/uploads', express.static(path.resolve(process.env.UPLOAD_DIR || './uploads')));

// API routes
app.use('/api/auth', authRoutes);
app.use('/api/admin', adminRoutes);
app.use('/api/visits', visitRoutes);
app.use('/api/tasks', photoRoutes);
app.use('/api/photos', photoRoutes);
app.use('/api/refs', refRoutes);
app.use('/api/reports', reportRoutes);
app.use('/api/admin/import', importRoutes);
app.use('/api/proposals', proposalRoutes);
app.use('/api/notifications', notificationRoutes);
app.use('/api/profile', profileRoutes);
app.use('/api/requests', requestRoutes);
app.use('/api/system/webhook', systemWebhookRoutes);
app.use('/api/mtr', mtrRoutes);
app.use('/api/contracts', contractRoutes);
app.use('/api/sync', syncRoutes);
app.use('/api/analytics', analyticsRoutes);

// Health check
app.get('/api/health', (_req, res) => {
  res.json({ status: 'ok', timestamp: new Date().toISOString() });
});

// Diagnostics endpoint (публичный, без авторизации) — для проверки подключения пользователей
app.get('/api/diagnostics/connection', (req, res) => {
  const diagnostics = {
    timestamp: new Date().toISOString(),
    client: {
      ip: req.ip,
      realIp: req.headers['x-real-ip'] || req.headers['x-forwarded-for'] || 'unknown',
      forwardedFor: req.headers['x-forwarded-for'] || null,
    },
    userAgent: req.headers['user-agent'] || 'unknown',
    accept: req.headers['accept'] || 'unknown',
    acceptLanguage: req.headers['accept-language'] || 'unknown',
    acceptEncoding: req.headers['accept-encoding'] || 'unknown',
    connection: req.headers['connection'] || 'unknown',
    protocol: req.protocol,
    secure: req.secure,
    host: req.headers['host'] || 'unknown',
    origin: req.headers['origin'] || null,
    referer: req.headers['referer'] || null,
    cookies: req.headers['cookie'] ? 'present' : 'absent',
    tls: {
      version: (req.socket as any)?.getProtocol?.() || 'unknown',
      encrypted: (req.socket as any)?.encrypted || false,
    },
    server: {
      apiVersion: getApiVersion(),
      nodeVersion: process.version,
    },
  };
  res.json(diagnostics);
});

// API version info
app.get('/api/version', (_req, res) => {
  res.json(getApiVersion());
});

// Error handler
app.use((err: any, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
  console.error('Server error:', err);
  res.status(500).json({ error: err.message || 'Внутренняя ошибка сервера' });
});

app.listen(PORT, () => {
  console.log(`Server running on http://localhost:${PORT}`);
  startCronJobs();
});
