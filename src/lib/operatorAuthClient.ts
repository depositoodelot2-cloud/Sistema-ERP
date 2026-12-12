import { signInWithCustomToken, signOut } from 'firebase/auth';
import { auth } from './firebase';

export interface OperatorFirebaseSession {
  uid: string;
  operatorId: string;
  empresaId: string;
  role: string;
}

/**
 * Authenticates an operator via the backend PIN validation endpoint and signs into
 * Firebase Auth silently using the returned Custom Token.
 * Prepared for activation after IAM and storage.rules verification.
 */
export async function authenticateOperatorWithCustomToken(
  operatorId: string,
  pin: string
): Promise<OperatorFirebaseSession> {
  const response = await fetch('/api/auth/operator-session', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ operatorId, pin }),
  });

  const payload = (await response.json().catch(() => ({}))) as {
    customToken?: string;
    operatorId?: string;
    role?: string;
    empresaId?: string;
    error?: string;
  };

  if (!response.ok || !payload.customToken) {
    throw new Error(payload.error || 'Falha ao autenticar sessão do operador.');
  }

  const credential = await signInWithCustomToken(auth, payload.customToken);
  const tokenResult = await credential.user.getIdTokenResult(true);

  const empresaId =
    typeof tokenResult.claims.empresaId === 'string'
      ? tokenResult.claims.empresaId
      : payload.empresaId || '';

  if (!empresaId) {
    throw new Error('Token autenticado sem vínculo de empresa válido.');
  }

  return {
    uid: credential.user.uid,
    operatorId: payload.operatorId || operatorId,
    empresaId,
    role: payload.role || 'cashier',
  };
}

export async function signOutFirebaseOperatorSession(): Promise<void> {
  if (auth.currentUser) {
    await signOut(auth);
  }
}

export async function getAuthenticatedEmpresaId(): Promise<string | null> {
  const user = auth.currentUser;
  if (!user) return null;
  try {
    const tokenResult = await user.getIdTokenResult();
    return typeof tokenResult.claims.empresaId === 'string'
      ? tokenResult.claims.empresaId
      : null;
  } catch {
    return null;
  }
}
