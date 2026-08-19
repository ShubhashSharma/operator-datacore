// ============================================================================
// Minimal read-only Google Drive client.
//
// Deliberately not the change-feed connector sketched in
// docs/runbooks/connect-google-drive.md: that syncs a whole drive into
// brain.gdrive_* and does not exist. This fetches ONE known file by ID, which
// is all the weekly 3PL stock import needs, and is the only thing that
// justifies a network call in an importer.
//
// No googleapis dependency on purpose. The refresh-token exchange and a single
// files.get are two fetch calls; pulling in the full SDK to make them would be
// the larger change. Node >= 20 gives us global fetch.
//
// Scope required: https://www.googleapis.com/auth/drive.readonly. The shared
// operator OAuth client already carries it.
// ============================================================================

import { loadEnv } from '../env.js';

const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const DRIVE_FILES_URL = 'https://www.googleapis.com/drive/v3/files';

/** A Google Sheet is not a file you can download; it has to be exported. */
const GOOGLE_SHEET_MIME = 'application/vnd.google-apps.spreadsheet';

export interface DriveFileMetadata {
  id: string;
  name: string;
  mimeType: string;
  /** RFC 3339. The 3PL's count date, far more trustworthy than "today". */
  modifiedTime: string;
  /** Absent for Google-native files, which have no byte size. */
  size?: string;
}

export class DriveError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DriveError';
  }
}

/**
 * Exchange the long-lived refresh token for a short-lived access token.
 *
 * Fails with an actionable message rather than a bare 400: a Google token
 * error is almost always one of three things (missing credential, revoked
 * grant, or a scope that was never consented to) and the operator needs to
 * know which.
 */
export async function getAccessToken(): Promise<string> {
  const env = loadEnv();
  const clientId = env.GOOGLE_OAUTH_CLIENT_ID;
  const clientSecret = env.GOOGLE_OAUTH_CLIENT_SECRET;
  const refreshToken = env.GOOGLE_OAUTH_REFRESH_TOKEN;

  const missing = [
    !clientId && 'GOOGLE_OAUTH_CLIENT_ID',
    !clientSecret && 'GOOGLE_OAUTH_CLIENT_SECRET',
    !refreshToken && 'GOOGLE_OAUTH_REFRESH_TOKEN',
  ].filter(Boolean);
  if (missing.length > 0) {
    throw new DriveError(
      `Google Drive credentials missing from .env: ${missing.join(', ')}.\n` +
      '  See docs/runbooks/connect-google-drive.md steps 1 and 2 to mint them.',
    );
  }

  const resp = await fetch(TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: clientId!,
      client_secret: clientSecret!,
      refresh_token: refreshToken!,
      grant_type: 'refresh_token',
    }),
  });

  const body = await resp.text();
  if (!resp.ok) {
    throw new DriveError(
      `Google token exchange failed (${resp.status}): ${body}\n` +
      '  invalid_grant usually means the refresh token was revoked or expired: ' +
      're-run step 2 of docs/runbooks/connect-google-drive.md.',
    );
  }

  const parsed = JSON.parse(body) as { access_token?: string };
  if (!parsed.access_token) {
    throw new DriveError(`Google token exchange returned no access_token: ${body}`);
  }
  return parsed.access_token;
}

/**
 * File metadata, which is what tells us how stale the stock count is. Fetched
 * before the content so the importer can refuse a stale file without
 * downloading it.
 */
export async function getFileMetadata(fileId: string, accessToken: string): Promise<DriveFileMetadata> {
  const url =
    `${DRIVE_FILES_URL}/${encodeURIComponent(fileId)}` +
    '?fields=id,name,mimeType,modifiedTime,size&supportsAllDrives=true';

  const resp = await fetch(url, { headers: { Authorization: `Bearer ${accessToken}` } });
  const body = await resp.text();

  if (resp.status === 404) {
    throw new DriveError(
      `Drive file ${fileId} not found, or not shared with the OAuth user.\n` +
      '  Drive permissions are per-user: a file you can open in your own browser is ' +
      'invisible to the API unless it is shared with the account that granted ' +
      'GOOGLE_OAUTH_REFRESH_TOKEN.',
    );
  }
  if (!resp.ok) {
    throw new DriveError(`Drive files.get failed for ${fileId} (${resp.status}): ${body}`);
  }
  return JSON.parse(body) as DriveFileMetadata;
}

/**
 * Download the file as CSV text.
 *
 * A real .csv comes back verbatim via alt=media. A Google Sheet has to go
 * through /export, which returns the FIRST tab only. Noted here because a
 * multi-tab sheet silently exporting one tab is exactly the kind of quiet
 * wrong answer this importer exists to avoid.
 */
export async function downloadFileAsCsv(
  fileId: string,
  accessToken: string,
  mimeType: string,
): Promise<string> {
  const url = mimeType === GOOGLE_SHEET_MIME
    ? `${DRIVE_FILES_URL}/${encodeURIComponent(fileId)}/export?mimeType=text/csv`
    : `${DRIVE_FILES_URL}/${encodeURIComponent(fileId)}?alt=media&supportsAllDrives=true`;

  const resp = await fetch(url, { headers: { Authorization: `Bearer ${accessToken}` } });
  if (!resp.ok) {
    throw new DriveError(`Drive download failed for ${fileId} (${resp.status}): ${await resp.text()}`);
  }
  return resp.text();
}

/** True when the file is a type we can read rows out of. */
export function isReadableAsCsv(mimeType: string): boolean {
  return mimeType === 'text/csv' || mimeType === 'text/plain' || mimeType === GOOGLE_SHEET_MIME;
}

/** Whole-days between the file's last edit and now. Negative clock skew clamps to 0. */
export function ageInDays(modifiedTime: string, now: Date = new Date()): number {
  const modified = new Date(modifiedTime).getTime();
  if (Number.isNaN(modified)) return Number.NaN;
  return Math.max(0, Math.floor((now.getTime() - modified) / 86_400_000));
}

/** The date the 3PL actually counted, as YYYY-MM-DD in UTC. */
export function modifiedDateIso(modifiedTime: string): string {
  return new Date(modifiedTime).toISOString().slice(0, 10);
}
