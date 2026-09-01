/**
 * Turning a receipt into a file the customer can keep.
 *
 * Separated from `receipt.ts` because that module is pure and testable, and this one is all
 * native side effects — printing, capturing, writing to disk and handing to the OS share
 * sheet. Keeping them apart is what lets the document itself be unit tested.
 *
 * ## Why the file is renamed before sharing
 *
 * `expo-print` writes to a cache path with a random name like
 * `.../Print/8f3a1b0c-....pdf`. Share that and the customer receives a file called
 * `8f3a1b0c-....pdf`, which is indistinguishable from every other receipt they have ever
 * saved. So it is copied to a deliberate filename first — the transaction type, the date and
 * the reference — because a receipt that cannot be found again is not much better than no
 * receipt.
 *
 * ## Why sharing rather than writing to Downloads
 *
 * There is no cross-platform "save to Downloads": iOS has no such folder, and on Android a
 * direct write needs either the Storage Access Framework or a permission that Google
 * restricts. The OS share sheet already contains "Save to Files" / "Save to Drive" /
 * "Download", plus every messaging and mail app, and it works identically on both
 * platforms — which matters because iOS is planned and must not need a second
 * implementation.
 */

import * as FileSystem from "expo-file-system/legacy";
import * as Print from "expo-print";
import * as Sharing from "expo-sharing";
import { captureRef } from "react-native-view-shot";

import { buildReceiptHtml, receiptFileName, type ReceiptData } from "./receipt";

export type ReceiptExportResult =
  | { ok: true; uri: string; fileName: string }
  | { ok: false; reason: "UNAVAILABLE" | "CANCELLED" | "FAILED"; message: string };

/**
 * Where generated receipts live.
 *
 * The cache directory, not document storage: a receipt is reproducible from the transaction
 * at any time, so keeping copies for ever would grow the app's footprint with files the
 * customer has already saved wherever they wanted them. The OS may reclaim this, which is
 * correct.
 */
const RECEIPT_DIR = `${FileSystem.cacheDirectory ?? ""}receipts/`;

async function ensureDir(): Promise<void> {
  try {
    const info = await FileSystem.getInfoAsync(RECEIPT_DIR);
    if (!info.exists) await FileSystem.makeDirectoryAsync(RECEIPT_DIR, { intermediates: true });
  } catch {
    // A missing cache directory is not recoverable here and the caller reports failure
    // anyway; throwing from a best-effort mkdir would lose the more useful error below.
  }
}

/** Move a generated file to a name a human can recognise. */
async function withFileName(sourceUri: string, fileName: string): Promise<string> {
  await ensureDir();
  const target = `${RECEIPT_DIR}${fileName}`;
  try {
    // Delete first: sharing the same receipt twice must not fail on an existing file.
    await FileSystem.deleteAsync(target, { idempotent: true });
    await FileSystem.moveAsync({ from: sourceUri, to: target });
    return target;
  } catch {
    // Renaming is a nicety. If it fails, the customer still gets their receipt.
    return sourceUri;
  }
}

async function share(uri: string, mimeType: string, dialogTitle: string): Promise<ReceiptExportResult> {
  const fileName = uri.split("/").pop() ?? "receipt";

  if (!(await Sharing.isAvailableAsync())) {
    /*
     * Reported rather than swallowed. The file exists but cannot be handed anywhere — and
     * telling somebody "saved" when they have no way to reach it is worse than telling them
     * it did not work.
     */
    return {
      ok: false,
      reason: "UNAVAILABLE",
      message: "Sharing is not available on this device, so the receipt could not be saved.",
    };
  }

  try {
    await Sharing.shareAsync(uri, {
      mimeType,
      dialogTitle,
      // iOS uses the UTI to decide which targets can accept the file; without it a PDF is
      // offered to fewer apps than can actually open one.
      UTI: mimeType === "application/pdf" ? "com.adobe.pdf" : "public.png",
    });
    return { ok: true, uri, fileName };
  } catch (e: any) {
    return {
      ok: false,
      reason: "FAILED",
      message: e?.message ?? "The receipt could not be shared.",
    };
  }
}

/** Render the receipt to a PDF and hand it to the share sheet. */
export async function exportReceiptPdf(data: ReceiptData): Promise<ReceiptExportResult> {
  try {
    const { uri } = await Print.printToFileAsync({
      html: buildReceiptHtml(data),
      // A4 at 72dpi. Fixed rather than device-derived so the same transaction produces the
      // same document on every phone — a receipt that reflows by handset is not a record.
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

/**
 * Capture the on-screen receipt card as a PNG and hand it to the share sheet.
 *
 * An image rather than a second rendering of the HTML, because this is the artifact people
 * actually want for WhatsApp: it looks exactly like what they were just looking at. Using
 * the real view also means it can never disagree with the screen.
 */
export async function exportReceiptImage(
  viewRef: Parameters<typeof captureRef>[0],
  data: ReceiptData,
): Promise<ReceiptExportResult> {
  try {
    const uri = await captureRef(viewRef, {
      format: "png",
      quality: 1,
      // 2x so the text is sharp when opened full-screen or zoomed. A 1x capture of a phone
      // card is legible on the phone and soft everywhere else.
      result: "tmpfile",
      // @ts-expect-error — `pixelRatio` is honoured by the native module but missing from
      // its published types (react-native-view-shot 4.0.3).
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
