/**
 * Attaching the proof of a name correction, and the PDF source that is waiting on a build.
 *
 * The interesting property here is not that the current build offers two sources. It is that
 * the third one, its copy, and the normalisation of whatever it returns are all already
 * correct — so the build that adds `expo-document-picker` does not also have to get the wording
 * and the filename handling right under time pressure. These tests exercise the
 * after-the-build behaviour today by passing the module list in.
 */
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

import {
  availableProofSources,
  canAttachPdf,
  proofFileName,
  proofFormatsNote,
  proofFromAsset,
  proofSourcesNote,
} from '../proofPicker';
import { MODULES_IN_BINARY, DEFERRED_UNTIL_NATIVE_BUILD } from '../nativeBinaryContract';
import { validateDocument } from '../changeRequestLogic';

/** The binary as it is today, and as it will be once the picker ships. */
const NOW = MODULES_IN_BINARY;
const AFTER_BUILD = [...MODULES_IN_BINARY, 'expo-document-picker'];

describe('the sources this build can offer', () => {
  it('offers the camera and the photo library today', () => {
    expect(availableProofSources(NOW).map((s) => s.id)).toEqual(['camera', 'library']);
  });

  it('does not offer a PDF source the binary cannot open', () => {
    /*
     * The whole point. Offering it would put a button on the screen whose only outcome is a
     * crash or an apology — and `nativeBinaryContract.ts` records what referencing an absent
     * native module cost the last time: an OTA that crashed on launch, then a rollback that
     * discarded every update and reverted the owner's phone to a months-old bundle.
     */
    expect(canAttachPdf(NOW)).toBe(false);
    expect(availableProofSources(NOW).some((s) => s.id === 'files')).toBe(false);
  });

  it('offers it as soon as the module is in the binary, with no other edit', () => {
    expect(canAttachPdf(AFTER_BUILD)).toBe(true);
    expect(availableProofSources(AFTER_BUILD).map((s) => s.id)).toEqual([
      'camera',
      'library',
      'files',
    ]);
  });

  it('gives every source a label and an icon the screen can render', () => {
    for (const source of availableProofSources(AFTER_BUILD)) {
      expect(source.label.length).toBeGreaterThan(4);
      expect(['camera', 'image', 'file-text']).toContain(source.icon);
    }
  });

  it('names the module each source needs, so nothing is offered on a guess', () => {
    const files = availableProofSources(AFTER_BUILD).find((s) => s.id === 'files');
    expect(files?.requires).toBe('expo-document-picker');
    for (const id of ['camera', 'library']) {
      expect(availableProofSources(NOW).find((s) => s.id === id)?.requires).toBeNull();
    }
  });
});

describe('the copy matches what the build can actually do', () => {
  it('promises only photos today', () => {
    /*
     * A dead end otherwise: the customer reads "PDF", goes looking for a way to attach one,
     * and there is none. Web says PDF because web has a file input.
     */
    expect(proofFormatsNote(NOW)).toBe('PNG or JPG (Max 5MB)');
    expect(proofFormatsNote(NOW)).not.toMatch(/pdf/i);
    expect(proofSourcesNote(NOW)).toMatch(/take or choose a photo/i);
  });

  it('promises PDF the moment PDF is possible', () => {
    expect(proofFormatsNote(AFTER_BUILD)).toBe('PNG, JPG, PDF (Max 5MB)');
    expect(proofSourcesNote(AFTER_BUILD)).toMatch(/upload a photo/i);
  });

  it('still names the four documents in both wordings', () => {
    for (const note of [proofSourcesNote(NOW), proofSourcesNote(AFTER_BUILD)]) {
      expect(note).toMatch(/NIN slip/);
      expect(note).toMatch(/Voter's Card/);
      expect(note).toMatch(/Passport/);
      expect(note).toMatch(/Court Affidavit/);
    }
  });

  it('matches the web wording once both can take a PDF', () => {
    const web = fs.readFileSync(
      path.join(__dirname, '..', '..', '..', 'pulsepay-web', 'src', 'features', 'profile', 'ChangeRequestCard.tsx'),
      'utf8',
    );
    expect(web).toContain('PNG, JPG, PDF (Max 5MB)');
    expect(proofFormatsNote(AFTER_BUILD)).toBe('PNG, JPG, PDF (Max 5MB)');
  });
});

describe('naming a picked file', () => {
  it('keeps a good filename as it is', () => {
    expect(proofFileName({ uri: 'file:///a', fileName: 'nin-slip.jpg', mimeType: 'image/jpeg' }))
      .toBe('nin-slip.jpg');
  });

  it('invents a name when the picker gives none', () => {
    /*
     * The real Android gap: `expo-image-picker` leaves `fileName` null for camera captures.
     * A nameless part is refused by the server's extension filter.
     */
    expect(proofFileName({ uri: 'file:///tmp/abc123', mimeType: 'image/jpeg' }))
      .toBe('correction-proof.jpg');
  });

  it('reads the extension off the URI when there is no name and no MIME type', () => {
    expect(proofFileName({ uri: 'file:///tmp/scan.png' })).toBe('correction-proof.png');
    expect(proofFileName({ uri: 'content://media/42' })).toBe('correction-proof.jpg');
  });

  it('corrects an extension that contradicts the reported content', () => {
    /*
     * ## Why this matters more than it used to
     *
     * The server now verifies magic bytes. A file the customer renamed `receipt.pdf` that is
     * really a JPEG would be sent with a `.pdf` extension, and refused as a format mismatch —
     * a refusal caused by our own naming rather than by anything they did. Trusting the
     * picker's MIME type over the filename is what prevents that.
     */
    expect(proofFileName({ uri: 'file:///a', fileName: 'receipt.pdf', mimeType: 'image/jpeg' }))
      .toBe('receipt.jpg');
    expect(proofFileName({ uri: 'file:///a', fileName: 'photo.jpg', mimeType: 'application/pdf' }))
      .toBe('photo.pdf');
  });

  it('keeps a document-picker filename that has no extension', () => {
    // `expo-document-picker` returns the user's own filename, which can be anything.
    expect(proofFileName({ uri: 'file:///a', name: 'Affidavit', mimeType: 'application/pdf' }))
      .toBe('Affidavit.pdf');
  });

  it('reads either field name, because the two pickers differ', () => {
    // image-picker gives `fileName`; document-picker gives `name`.
    expect(proofFileName({ uri: 'file:///a', fileName: 'x.png', mimeType: 'image/png' })).toBe('x.png');
    expect(proofFileName({ uri: 'file:///a', name: 'y.png', mimeType: 'image/png' })).toBe('y.png');
  });

  it('always produces a name the shared validator accepts', () => {
    /*
     * The property that actually matters — every path through the naming logic has to end in
     * something `validateDocument` will pass, or the customer is blocked by our own filename.
     */
    const assets = [
      { uri: 'file:///a' },
      { uri: 'file:///a.png' },
      { uri: 'content://media/42', fileName: null, mimeType: null },
      { uri: 'file:///a', fileName: 'Affidavit', mimeType: 'application/pdf' },
      { uri: 'file:///a', fileName: 'weird.name.with.dots.jpeg', mimeType: 'image/jpeg' },
      { uri: 'file:///a', fileName: '', mimeType: 'image/png' },
      { uri: 'file:///a', name: 'scan.PDF', mimeType: 'application/pdf' },
    ];
    for (const asset of assets) {
      const proof = proofFromAsset(asset as any);
      expect(
        validateDocument(proof, 'NIN_SLIP'),
        `${JSON.stringify(asset)} produced "${proof.name}", which the validator rejects`,
      ).toBeNull();
    }
  });
});

describe('reducing an asset to an upload part', () => {
  it('carries the URI through untouched', () => {
    // React Native streams the file off disk from this URI; altering it breaks the upload.
    expect(proofFromAsset({ uri: 'file:///tmp/x.jpg', fileName: 'x.jpg', mimeType: 'image/jpeg' }).uri)
      .toBe('file:///tmp/x.jpg');
  });

  it('prefers the size field each picker actually populates', () => {
    expect(proofFromAsset({ uri: 'f', fileName: 'a.jpg', fileSize: 1234 }).size).toBe(1234);
    expect(proofFromAsset({ uri: 'f', name: 'a.pdf', size: 5678 }).size).toBe(5678);
  });

  it('leaves the size undefined rather than zero when neither is given', () => {
    /*
     * `validateDocument` lets an unmeasurable file through to the server on purpose; a `0`
     * here would instead read as an empty file and be refused locally.
     */
    expect(proofFromAsset({ uri: 'f', fileName: 'a.jpg' }).size).toBeUndefined();
  });

  it('derives a MIME type when the picker omits one', () => {
    expect(proofFromAsset({ uri: 'f', fileName: 'a.pdf' }).type).toBe('application/pdf');
    expect(proofFromAsset({ uri: 'f', fileName: 'a.png' }).type).toBe('image/png');
    expect(proofFromAsset({ uri: 'f', fileName: 'a.jpg' }).type).toBe('image/jpeg');
  });

  it('produces a PDF part the server would accept', () => {
    const proof = proofFromAsset({
      uri: 'file:///tmp/affidavit.pdf',
      name: 'Court Affidavit.pdf',
      mimeType: 'application/pdf',
      size: 900_000,
    });
    expect(proof.type).toBe('application/pdf');
    expect(proof.name.toLowerCase().endsWith('.pdf')).toBe(true);
    expect(validateDocument(proof, 'COURT_AFFIDAVIT')).toBeNull();
  });
});

describe('the deferred native work is recorded', () => {
  const entry = DEFERRED_UNTIL_NATIVE_BUILD.find((e) =>
    e.needs.includes('expo-document-picker'),
  );

  it('names the PDF picker as waiting on a build', () => {
    /*
     * This is the file somebody bumping SHIPPED_VERSION_CODE for a new build has to open, so
     * the entry existing is what stops the feature being silently lost — which is exactly
     * what happened to the two features deferred at v20.
     */
    expect(entry, 'expo-document-picker should be recorded as deferred').toBeTruthy();
    expect(entry!.restoreIn).toContain('proofPicker.ts');
  });

  it('says what it costs to be without it', () => {
    // Not a bare TODO. A reader has to be able to judge the priority.
    expect(entry!.why).toMatch(/pdf|affidavit|photograph/i);
    expect(entry!.why.length).toBeGreaterThan(80);
  });

  it('is genuinely absent from the binary, so the entry is not stale', () => {
    expect(MODULES_IN_BINARY).not.toContain('expo-document-picker');
  });

  it('is not imported anywhere in the OTA bundle', () => {
    /*
     * Enforced properly by nativeBinaryContract.test.ts across the whole tree; asserted here
     * too because this is the file most likely to acquire the import by accident, and the
     * failure mode is a crash on launch rather than a test-shaped complaint.
     */
    const source = fs.readFileSync(path.join(__dirname, '..', 'proofPicker.ts'), 'utf8');
    const code = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
    expect(code).not.toMatch(/from\s+['"]expo-document-picker['"]/);
    expect(code).not.toMatch(/require\(\s*['"]expo-document-picker['"]/);
  });
});
