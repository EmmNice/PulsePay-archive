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

const NOW = MODULES_IN_BINARY;
const AFTER_BUILD = [...MODULES_IN_BINARY, 'expo-document-picker'];

describe('the sources this build can offer', () => {
  it('offers the camera and the photo library today', () => {
    expect(availableProofSources(NOW).map((s) => s.id)).toEqual(['camera', 'library']);
  });

  it('does not offer a PDF source the binary cannot open', () => {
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
    expect(proofFileName({ uri: 'file:///tmp/abc123', mimeType: 'image/jpeg' }))
      .toBe('correction-proof.jpg');
  });

  it('reads the extension off the URI when there is no name and no MIME type', () => {
    expect(proofFileName({ uri: 'file:///tmp/scan.png' })).toBe('correction-proof.png');
    expect(proofFileName({ uri: 'content://media/42' })).toBe('correction-proof.jpg');
  });

  it('corrects an extension that contradicts the reported content', () => {
    expect(proofFileName({ uri: 'file:///a', fileName: 'receipt.pdf', mimeType: 'image/jpeg' }))
      .toBe('receipt.jpg');
    expect(proofFileName({ uri: 'file:///a', fileName: 'photo.jpg', mimeType: 'application/pdf' }))
      .toBe('photo.pdf');
  });

  it('keeps a document-picker filename that has no extension', () => {
    expect(proofFileName({ uri: 'file:///a', name: 'Affidavit', mimeType: 'application/pdf' }))
      .toBe('Affidavit.pdf');
  });

  it('reads either field name, because the two pickers differ', () => {
    expect(proofFileName({ uri: 'file:///a', fileName: 'x.png', mimeType: 'image/png' })).toBe('x.png');
    expect(proofFileName({ uri: 'file:///a', name: 'y.png', mimeType: 'image/png' })).toBe('y.png');
  });

  it('always produces a name the shared validator accepts', () => {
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
    expect(proofFromAsset({ uri: 'file:///tmp/x.jpg', fileName: 'x.jpg', mimeType: 'image/jpeg' }).uri)
      .toBe('file:///tmp/x.jpg');
  });

  it('prefers the size field each picker actually populates', () => {
    expect(proofFromAsset({ uri: 'f', fileName: 'a.jpg', fileSize: 1234 }).size).toBe(1234);
    expect(proofFromAsset({ uri: 'f', name: 'a.pdf', size: 5678 }).size).toBe(5678);
  });

  it('leaves the size undefined rather than zero when neither is given', () => {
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
    expect(entry, 'expo-document-picker should be recorded as deferred').toBeTruthy();
    expect(entry!.restoreIn).toContain('proofPicker.ts');
  });

  it('says what it costs to be without it', () => {
    expect(entry!.why).toMatch(/pdf|affidavit|photograph/i);
    expect(entry!.why.length).toBeGreaterThan(80);
  });

  it('is genuinely absent from the binary, so the entry is not stale', () => {
    expect(MODULES_IN_BINARY).not.toContain('expo-document-picker');
  });

  it('is not imported anywhere in the OTA bundle', () => {
    const source = fs.readFileSync(path.join(__dirname, '..', 'proofPicker.ts'), 'utf8');
    const code = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
    expect(code).not.toMatch(/from\s+['"]expo-document-picker['"]/);
    expect(code).not.toMatch(/require\(\s*['"]expo-document-picker['"]/);
  });
});
