import * as FileSystem from 'expo-file-system/legacy';
import * as Sharing from 'expo-sharing';

import { apiDownload, ApiError } from './api';
import { bytesToBase64, looksLikePdf } from './base64';
import { withLockSuppressed } from '@/lib/lockSuppression';

export type SavedFileResult =
  | { ok: true; uri: string; fileName: string }
  | { ok: false; reason: 'UNAVAILABLE' | 'FAILED' | 'NOT_A_PDF'; message: string };

const DIR = `${FileSystem.cacheDirectory ?? ''}downloads/`;

/**
 * Download a file from the API, keep it in the app's cache, and open the share sheet — from which
 * the customer can save it to Files / Drive, open it in a viewer, or send it on.
 *
 * The bytes are the server's, untouched: a statement is never assembled on the phone.
 */
export async function downloadAndShare(input: {
  path: string;
  fallbackName: string;
  expectPdf?: boolean;
  dialogTitle: string;
}): Promise<SavedFileResult> {
  try {
    const file = await apiDownload(input.path, { timeoutMs: 60_000 });
    const isPdf = /application\/pdf/i.test(file.contentType) || looksLikePdf(file.bytes);
    if (input.expectPdf && !(isPdf && looksLikePdf(file.bytes))) {
      return { ok: false, reason: 'NOT_A_PDF', message: 'The statement did not download correctly. Please try again.' };
    }
    const fileName = file.filename ?? input.fallbackName;

    const info = await FileSystem.getInfoAsync(DIR).catch(() => null);
    if (!info?.exists) await FileSystem.makeDirectoryAsync(DIR, { intermediates: true }).catch(() => {});
    const uri = `${DIR}${fileName}`;
    await FileSystem.writeAsStringAsync(uri, bytesToBase64(file.bytes), {
      encoding: FileSystem.EncodingType.Base64,
    });

    if (!(await Sharing.isAvailableAsync())) {
      return { ok: false, reason: 'UNAVAILABLE', message: 'Sharing is not available on this device.' };
    }
    await withLockSuppressed(() => Sharing.shareAsync(uri, {
      mimeType: file.contentType,
      dialogTitle: input.dialogTitle,
      ...(isPdf ? { UTI: 'com.adobe.pdf' } : {}),
    }));
    return { ok: true, uri, fileName };
  } catch (e: unknown) {
    return {
      ok: false,
      reason: 'FAILED',
      message: e instanceof ApiError ? e.message : 'The download did not finish. Check your connection and try again.',
    };
  }
}
