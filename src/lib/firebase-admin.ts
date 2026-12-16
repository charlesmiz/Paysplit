import fs from 'node:fs';
import path from 'node:path';
import { initializeApp, getApps, getApp } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';

export interface FirebaseProjectConfig {
  projectId: string;
}

function resolveFirebaseConfigCandidatePaths(): string[] {
  const candidates = [
    path.resolve(process.cwd(), 'firebase-applet-config.json'),
  ];

  if (typeof __dirname === 'string' && __dirname.length > 0) {
    candidates.push(
      path.resolve(__dirname, '../../firebase-applet-config.json'),
      path.resolve(__dirname, '../firebase-applet-config.json'),
      path.resolve(__dirname, 'firebase-applet-config.json'),
    );
  }

  return Array.from(new Set(candidates));
}

export function loadFirebaseProjectConfig(
  env: NodeJS.ProcessEnv = process.env,
): FirebaseProjectConfig {
  const candidates = resolveFirebaseConfigCandidatePaths();

  for (const candidatePath of candidates) {
    if (!fs.existsSync(candidatePath)) {
      continue;
    }

    const raw = fs.readFileSync(candidatePath, 'utf8');
    const parsed = JSON.parse(raw) as Partial<FirebaseProjectConfig>;
    const projectId =
      typeof parsed.projectId === 'string' ? parsed.projectId.trim() : '';

    if (!projectId) {
      throw new Error(
        `Invalid Firebase config at ${candidatePath}: missing projectId.`,
      );
    }

    return { projectId };
  }

  const envProjectId = env['FIREBASE_PROJECT_ID']?.trim();
  if (envProjectId) {
    return { projectId: envProjectId };
  }

  throw new Error(
    'Unable to locate firebase-applet-config.json (and FIREBASE_PROJECT_ID is not set). Ensure firebase-applet-config.json is included in the server bundle.',
  );
}

const firebaseConfig = loadFirebaseProjectConfig();

const adminApp = getApps().length
  ? getApp()
  : initializeApp({
      projectId: firebaseConfig.projectId,
    });

export const adminAuth = getAuth(adminApp);
