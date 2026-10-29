import * as FileSystem from "expo-file-system/legacy";
import * as Print from "expo-print";
import * as Sharing from "expo-sharing";
import { captureRef } from "react-native-view-shot";

import { buildReceiptHtml, receiptFileName, type ReceiptData } from "./receipt";
import { withLockSuppressed } from '@/lib/lockSuppression';

export type ReceiptExportResult =
  | { ok: true; uri: string; fileName: string }
  | { ok: false; reason: "UNAVAILABLE" | "CANCELLED" | "FAILED"; message: string };

const RECEIPT_DIR = `${FileSystem.cacheDirectory ?? ""}receipts/`;

async function ensureDir(): Promise<void> {
  try {
    const info = await FileSystem.getInfoAsync(RECEIPT_DIR);
    if (!info.exists) await FileSystem.makeDirectoryAsync(RECEIPT_DIR, { intermediates: true });
  } catch {
  }
}

async function withFileName(sourceUri: string, fileName: string): Promise<string> {
  await ensureDir();
  const target = `${RECEIPT_DIR}${fileName}`;
  try {
    await FileSystem.deleteAsync(target, { idempotent: true });
    await FileSystem.moveAsync({ from: sourceUri, to: target });
    return target;
  } catch {
    return sourceUri;
  }
}

async function share(uri: string, mimeType: string, dialogTitle: string): Promise<ReceiptExportResult> {
  const fileName = uri.split("/").pop() ?? "receipt";

  if (!(await Sharing.isAvailableAsync())) {
    return {
      ok: false,
      reason: "UNAVAILABLE",
      message: "Sharing is not available on this device, so the receipt could not be saved.",
    };
  }

  try {
    await withLockSuppressed(() => Sharing.shareAsync(uri, {
      mimeType,
      dialogTitle,
      UTI: mimeType === "application/pdf" ? "com.adobe.pdf" : "public.png",
    }));
    return { ok: true, uri, fileName };
  } catch (e: any) {
    return {
      ok: false,
      reason: "FAILED",
      message: e?.message ?? "The receipt could not be shared.",
    };
  }
}

export async function exportReceiptPdf(data: ReceiptData): Promise<ReceiptExportResult> {
  try {
    const { uri } = await Print.printToFileAsync({
      html: buildReceiptHtml(data),
      width: 595,
      height: 842,
      base64: false,
    });
    const named = await withFileName(uri, receiptFileName(data, "pdf"));
    return await share(named, "application/pdf", "Save or share your receipt");
  } catch (e: any) {
    return {
      ok: false,
      reason: "FAILED",
      message: e?.message ?? "The receipt could not be created.",
    };
  }
}

export async function exportReceiptImage(
  viewRef: Parameters<typeof captureRef>[0],
  data: ReceiptData,
): Promise<ReceiptExportResult> {
  try {
    const uri = await captureRef(viewRef, {
      format: "png",
      quality: 1,
      result: "tmpfile",
      // @ts-expect-error — `pixelRatio` is honoured by the native module but missing from
      pixelRatio: 2,
    });
    const named = await withFileName(String(uri), receiptFileName(data, "png"));
    return await share(named, "image/png", "Save or share your receipt");
  } catch (e: any) {
    return {
      ok: false,
      reason: "FAILED",
      message: e?.message ?? "The receipt image could not be created.",
    };
  }
}
