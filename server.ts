import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import express, { type Request, type Response } from 'express';
import { getApp, getApps, initializeApp, type App } from 'firebase-admin/app';
import { getAuth, type Auth } from 'firebase-admin/auth';
import { getFirestore, type Firestore } from 'firebase-admin/firestore';

interface FirebaseAppletConfig {
  projectId: string;
  firestoreDatabaseId?: string;
  storageBucket?: string;
}

interface AdminContext {
  app: App;
  auth: Auth;
  db: Firestore;
  config: FirebaseAppletConfig;
}

interface RateLimitEntry {
  failures: number;
  windowStart: number;
  blockedUntil: number;
}

const PORT = Number(process.env.PORT) || 3000;
const HOST = '0.0.0.0';
const MAX_PIN_ATTEMPTS = 5;
const ATTEMPT_WINDOW_MS = 5 * 60 * 1000;
const BLOCK_DURATION_MS = 5 * 60 * 1000;
const VALID_ROLES = new Set(['admin', 'manager', 'cashier']);

const pinAttempts = new Map<string, RateLimitEntry>();

function readFirebaseConfig(): FirebaseAppletConfig {
  const configPath = path.resolve(process.cwd(), 'firebase-applet-config.json');
  const raw = fs.readFileSync(configPath, 'utf8');
  const parsed = JSON.parse(raw) as FirebaseAppletConfig;

  if (!parsed.projectId || parsed.projectId === 'remixed-project-id') {
    throw new Error('Firebase projectId is missing or unconfigured in firebase-applet-config.json.');
  }
  return parsed;
}

function getFirebaseAdminContext(): AdminContext {
  const config = readFirebaseConfig();
  const app = getApps().length
    ? getApp()
    : initializeApp({
        projectId: config.projectId,
      });

  const db =
    config.firestoreDatabaseId && config.firestoreDatabaseId !== '(default)'
      ? getFirestore(app, config.firestoreDatabaseId)
      : getFirestore(app);

  const auth = getAuth(app);
  return { app, auth, db, config };
}

function safeComparePin(expectedPin: string, providedPin: string): boolean {
  const expectedDigest = crypto.createHash('sha256').update(expectedPin, 'utf8').digest();
  const providedDigest = crypto.createHash('sha256').update(providedPin, 'utf8').digest();
  return crypto.timingSafeEqual(expectedDigest, providedDigest);
}

function getClientIp(req: Request): string {
  const forwarded = req.headers['x-forwarded-for'];
  if (typeof forwarded === 'string' && forwarded.trim()) {
    return forwarded.split(',')[0].trim();
  }
  return req.ip || 'unknown';
}

function checkRateLimit(key: string): { allowed: boolean; retryAfterSec: number } {
  const now = Date.now();
  const entry = pinAttempts.get(key);
  if (!entry) return { allowed: true, retryAfterSec: 0 };

  if (entry.blockedUntil > now) {
    return {
      allowed: false,
      retryAfterSec: Math.max(1, Math.ceil((entry.blockedUntil - now) / 1000)),
    };
  }

  if (now - entry.windowStart > ATTEMPT_WINDOW_MS) {
    pinAttempts.delete(key);
    return { allowed: true, retryAfterSec: 0 };
  }

  return { allowed: true, retryAfterSec: 0 };
}

function recordFailedAttempt(key: string): void {
  const now = Date.now();
  const existing = pinAttempts.get(key);
  if (!existing || now - existing.windowStart > ATTEMPT_WINDOW_MS) {
    pinAttempts.set(key, {
      failures: 1,
      windowStart: now,
      blockedUntil: 0,
    });
    return;
  }

  const nextFailures = existing.failures + 1;
  pinAttempts.set(key, {
    failures: nextFailures,
    windowStart: existing.windowStart,
    blockedUntil: nextFailures >= MAX_PIN_ATTEMPTS ? now + BLOCK_DURATION_MS : 0,
  });
}

function clearRateLimit(key: string): void {
  pinAttempts.delete(key);
}

function isPermissionOrIamError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  const code = typeof err === 'object' && err !== null && 'code' in err ? String((err as { code: unknown }).code) : '';
  return (
    code === '7' ||
    code.includes('permission-denied') ||
    msg.includes('PERMISSION_DENIED') ||
    msg.includes('iam.serviceAccounts.signBlob') ||
    msg.includes('Permission') ||
    msg.includes('Could not load the default credentials')
  );
}

async function startServer() {
  const app = express();
  app.set('trust proxy', true);
  app.use(express.json({ limit: '16kb' }));

  // Read-only health check (does not touch Firestore or return instance metadata)
  app.get('/api/auth/status', (_req: Request, res: Response) => {
    try {
      const config = readFirebaseConfig();
      res.json({
        ok: true,
        projectId: config.projectId,
        databaseId: config.firestoreDatabaseId || '(default)',
      });
    } catch {
      res.status(500).json({ ok: false, error: 'Firebase configuration unavailable.' });
    }
  });

  // Server-side PIN validation & Custom Token issuance for Storage multi-tenant rules
  app.post('/api/auth/operator-session', async (req: Request, res: Response) => {
    const body = req.body as Record<string, unknown> | null;
    const rawOperatorId = body && typeof body.operatorId === 'string' ? body.operatorId.trim() : '';
    const rawPin = body && typeof body.pin === 'string' ? body.pin : '';

    if (
      !rawOperatorId ||
      rawOperatorId.length > 128 ||
      !/^[a-zA-Z0-9_-]+$/.test(rawOperatorId)
    ) {
      res.status(400).json({ error: 'Identificador de operador inválido.' });
      return;
    }

    if (!rawPin || rawPin.length > 20) {
      res.status(400).json({ error: 'PIN inválido.' });
      return;
    }

    const rateKey = `${getClientIp(req)}::${rawOperatorId}`;
    const rateCheck = checkRateLimit(rateKey);
    if (!rateCheck.allowed) {
      res.status(429).json({
        error: `Muitas tentativas inválidas. Aguarde ${rateCheck.retryAfterSec}s e tente novamente.`,
      });
      return;
    }

    try {
      const { auth, db } = getFirebaseAdminContext();

      // Read operator & permanent settings/general without modifying any existing data
      const [operatorSnap, settingsSnap] = await Promise.all([
        db.collection('operators').doc(rawOperatorId).get(),
        db.collection('settings').doc('general').get(),
      ]);

      if (!operatorSnap.exists) {
        recordFailedAttempt(rateKey);
        res.status(401).json({ error: 'Operador não encontrado ou PIN inválido.' });
        return;
      }

      const operatorData = operatorSnap.data() as Record<string, unknown>;
      if (operatorData.active !== true) {
        res.status(403).json({ error: 'Operador inativo.' });
        return;
      }

      const storedPin = typeof operatorData.pin === 'string' ? operatorData.pin : '';
      if (!storedPin || !safeComparePin(storedPin, rawPin)) {
        recordFailedAttempt(rateKey);
        res.status(401).json({ error: 'PIN incorreto.' });
        return;
      }

      const settingsData = settingsSnap.exists
        ? (settingsSnap.data() as Record<string, unknown>)
        : {};
      const settingsEmpresaId =
        typeof settingsData.empresaId === 'string' && settingsData.empresaId.trim()
          ? settingsData.empresaId.trim()
          : typeof settingsData.companyId === 'string' && settingsData.companyId.trim()
            ? settingsData.companyId.trim()
            : typeof settingsData.tenantId === 'string' && settingsData.tenantId.trim()
              ? settingsData.tenantId.trim()
              : '';

      if (!settingsEmpresaId) {
        res.status(412).json({
          error: 'empresaId permanente ainda não configurado em settings/general.',
        });
        return;
      }

      // Enforce operator->company binding if explicitly stored on operator document
      if (
        typeof operatorData.empresaId === 'string' &&
        operatorData.empresaId.trim() &&
        operatorData.empresaId.trim() !== settingsEmpresaId
      ) {
        res.status(403).json({
          error: 'Operador não pertence à empresa autorizada.',
        });
        return;
      }

      const roleRaw = typeof operatorData.role === 'string' ? operatorData.role : 'cashier';
      const role = VALID_ROLES.has(roleRaw) ? roleRaw : 'cashier';

      const uid = `op_${rawOperatorId.slice(0, 100)}`;
      const customToken = await auth.createCustomToken(uid, {
        empresaId: settingsEmpresaId,
        role,
        operatorId: rawOperatorId,
      });

      clearRateLimit(rateKey);
      res.json({
        customToken,
        operatorId: rawOperatorId,
        role,
        empresaId: settingsEmpresaId,
      });
    } catch (err) {
      if (isPermissionOrIamError(err)) {
        res.status(503).json({
          error: 'Permissões IAM do Firebase Admin ainda não configuradas para o projeto.',
        });
        return;
      }
      console.error('[Auth] Erro ao emitir sessão de operador.');
      res.status(500).json({ error: 'Falha interna ao validar sessão do operador.' });
    }
  });

  if (process.env.NODE_ENV !== 'production') {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(process.cwd(), 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req: Request, res: Response) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  app.listen(PORT, HOST, () => {
    console.log(`Server listening on http://${HOST}:${PORT}`);
  });
}

startServer().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
