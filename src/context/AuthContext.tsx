import * as React from 'react';
import { authApi, setMemorySessionToken } from '../lib/api-client.ts';
import { signInWithGoogle, signOutFirebase } from '../lib/firebase.ts';
import type { AuthenticatedContextDTO } from '../shared/types/domain.ts';

interface AuthContextValue {
  authContext: AuthenticatedContextDTO | null;
  loading: boolean;
  previewVerificationPath: string | null;
  setPreviewVerificationPath: (path: string | null) => void;
  setAuthContext: (ctx: AuthenticatedContextDTO | null) => void;
  refreshSession: () => Promise<AuthenticatedContextDTO | null>;
  signInWithGoogleAccount: (
    adminPortal?: boolean,
  ) => Promise<AuthenticatedContextDTO>;
  logout: () => Promise<void>;
}

const AuthContext = React.createContext<AuthContextValue | null>(null);

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const [authContext, setAuthContext] =
    React.useState<AuthenticatedContextDTO | null>(null);
  const [loading, setLoading] = React.useState(true);
  const [previewVerificationPath, setPreviewVerificationPath] = React.useState<
    string | null
  >(null);

  const refreshSession = React.useCallback(async () => {
    try {
      const response = await authApi.getSession();
      const next = response.authenticated ? response.data : null;
      setAuthContext(next);
      return next;
    } catch {
      setAuthContext(null);
      return null;
    } finally {
      setLoading(false);
    }
  }, []);

  React.useEffect(() => {
    void refreshSession();
  }, [refreshSession]);

  const signInWithGoogleAccount = React.useCallback(
    async (adminPortal = false) => {
      const credential = await signInWithGoogle();
      try {
        const idToken = await credential.user.getIdToken();
        const synced = await authApi.syncFirebase(idToken, adminPortal);
        setAuthContext(synced.data);
        return synced.data;
      } catch (err) {
        await signOutFirebase().catch(() => {});
        throw err;
      }
    },
    [],
  );

  const logout = React.useCallback(async () => {
    try {
      await authApi.logout();
    } finally {
      setMemorySessionToken(null);
      setPreviewVerificationPath(null);
      setAuthContext(null);
      try {
        await signOutFirebase();
      } catch {
        // Ignore if user wasn't signed in with Firebase
      }
    }
  }, []);

  const value = React.useMemo<AuthContextValue>(
    () => ({
      authContext,
      loading,
      previewVerificationPath,
      setPreviewVerificationPath,
      setAuthContext,
      refreshSession,
      signInWithGoogleAccount,
      logout,
    }),
    [
      authContext,
      loading,
      previewVerificationPath,
      refreshSession,
      signInWithGoogleAccount,
      logout,
    ],
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthContextValue {
  const ctx = React.useContext(AuthContext);
  if (!ctx) {
    throw new Error('useAuth must be used inside AuthProvider');
  }
  return ctx;
}
