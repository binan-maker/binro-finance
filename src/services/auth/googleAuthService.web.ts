import { getSupabaseClient } from '@/services/supabase/client';
import { isSupabaseConfigured } from '@/services/supabase/config';
import type { UpdateSettingsInput } from '@/types/database';
import type { AppSettings } from '@/types/models';

export interface GoogleAuthUserProfile {
  userId: string;
  email: string | null;
  googleName: string | null;
  googleAvatarUrl: string | null;
  createdAt?: string | null;
  lastSignInAt?: string | null;
}

export type GoogleSignInFlowResult =
  | { status: 'success'; profile: GoogleAuthUserProfile }
  | { status: 'cancelled' }
  | { status: 'error'; message: string };

export function ensureGoogleSignInConfigured(_webClientId: string): void {
  // No-op on web: native GoogleSignin module is Android/iOS only.
}

export function resetGoogleSignInConfigCacheForTests(): void {
  // No-op on web.
}

export async function signInWithGoogleAccount(): Promise<GoogleSignInFlowResult> {
  if (!isSupabaseConfigured()) {
    return {
      status: 'error',
      message:
        'Cloud sync is not configured yet. Add your Supabase credentials in .env to enable sign-in.',
    };
  }

  const supabase = getSupabaseClient();
  if (!supabase) {
    return {
      status: 'error',
      message: 'Supabase client is unavailable.',
    };
  }

  return {
    status: 'error',
    message:
      'Native Google Sign-In is available in the Android mobile build. Local ledger features work offline in web preview.',
  };
}

export async function signOutGoogleAndSupabase(): Promise<void> {
  const supabase = getSupabaseClient();
  if (supabase) {
    try {
      await supabase.auth.signOut({ scope: 'local' });
    } catch {
      // Non-fatal local session cleanup
    }
  }
}

export function buildGoogleFallbackProfilePatch(
  currentSettings: AppSettings,
  profile: GoogleAuthUserProfile,
): UpdateSettingsInput {
  const patch: UpdateSettingsInput = {};

  if (profile.googleName?.trim()) {
    patch.googleName = profile.googleName.trim();
  }
  if (profile.email?.trim()) {
    patch.googleEmail = profile.email.trim();
  }
  if (profile.googleAvatarUrl?.trim()) {
    patch.googleAvatarUrl = profile.googleAvatarUrl.trim();
  }

  if (!currentSettings.profileName?.trim() && profile.googleName?.trim()) {
    patch.profileName = profile.googleName.trim();
  }

  return patch;
}

export function extractAuthProfileFromSessionUser(user: {
  id: string;
  email?: string | null;
  created_at?: string | null;
  last_sign_in_at?: string | null;
  user_metadata?: Record<string, unknown>;
}): GoogleAuthUserProfile {
  const meta = user.user_metadata ?? {};
  const fullName =
    typeof meta.full_name === 'string'
      ? meta.full_name
      : typeof meta.name === 'string'
        ? meta.name
        : null;
  const avatarUrl =
    typeof meta.avatar_url === 'string'
      ? meta.avatar_url
      : typeof meta.picture === 'string'
        ? meta.picture
        : null;

  return {
    userId: user.id,
    email: user.email ?? null,
    googleName: fullName,
    googleAvatarUrl: avatarUrl,
    createdAt: typeof user.created_at === 'string' ? user.created_at : null,
    lastSignInAt: typeof user.last_sign_in_at === 'string' ? user.last_sign_in_at : null,
  };
}
