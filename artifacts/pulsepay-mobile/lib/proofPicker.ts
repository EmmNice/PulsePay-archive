import { MODULES_IN_BINARY } from './nativeBinaryContract';

export type ProofSourceId = 'camera' | 'library' | 'files';

export interface ProofSource {
  id: ProofSourceId;
  label: string;
  icon: 'camera' | 'image' | 'file-text';
  requires: string | null;
}

const ALL_SOURCES: readonly ProofSource[] = [
  { id: 'camera', label: 'Take a photo', icon: 'camera', requires: null },
  { id: 'library', label: 'Choose a photo', icon: 'image', requires: null },
  { id: 'files', label: 'Choose a file', icon: 'file-text', requires: 'expo-document-picker' },
];

export function availableProofSources(
  modulesInBinary: readonly string[] = MODULES_IN_BINARY,
): ProofSource[] {
  return ALL_SOURCES.filter((s) => !s.requires || modulesInBinary.includes(s.requires));
}

export function canAttachPdf(modulesInBinary: readonly string[] = MODULES_IN_BINARY): boolean {
  return availableProofSources(modulesInBinary).some((s) => s.id === 'files');
}

export function proofFormatsNote(
  modulesInBinary: readonly string[] = MODULES_IN_BINARY,
): string {
  return canAttachPdf(modulesInBinary) ? 'PNG, JPG, PDF (Max 5MB)' : 'PNG or JPG (Max 5MB)';
}

export function proofSourcesNote(
  modulesInBinary: readonly string[] = MODULES_IN_BINARY,
): string {
  return canAttachPdf(modulesInBinary)
    ? "Upload a photo of your NIN slip, Voter's Card, Passport, or Court Affidavit."
    : "Take or choose a photo of your NIN slip, Voter's Card, Passport, or Court Affidavit.";
}

export interface PickedProof {
  uri: string;
  name: string;
  type: string;
  size?: number;
}

export interface PickerAsset {
  uri: string;
  fileName?: string | null;
  name?: string | null;
  mimeType?: string | null;
  fileSize?: number | null;
  size?: number | null;
}

function mimeForName(name: string): string {
  const lowered = name.toLowerCase();
  if (lowered.endsWith('.png')) return 'image/png';
  if (lowered.endsWith('.pdf')) return 'application/pdf';
  if (lowered.endsWith('.webp')) return 'image/webp';
  return 'image/jpeg';
}

export function proofFileName(asset: PickerAsset, fallbackBase = 'correction-proof'): string {
  const given = (asset.fileName ?? asset.name ?? '').trim();

  const fromMime = extensionForMime(asset.mimeType);
  if (given) {
    const dot = given.lastIndexOf('.');
    const hasKnownExtension = dot > 0 && ACCEPTED_EXTENSIONS.includes(given.slice(dot).toLowerCase());
    if (hasKnownExtension && (!fromMime || given.slice(dot).toLowerCase() === fromMime)) {
      return given;
    }
    const base = dot > 0 ? given.slice(0, dot) : given;
    return `${base}${fromMime ?? extensionFromUri(asset.uri)}`;
  }

  return `${fallbackBase}${fromMime ?? extensionFromUri(asset.uri)}`;
}

const ACCEPTED_EXTENSIONS = ['.png', '.jpg', '.jpeg', '.pdf', '.webp'];

function extensionForMime(mime: string | null | undefined): string | null {
  switch ((mime ?? '').toLowerCase()) {
    case 'image/png':
      return '.png';
    case 'image/jpeg':
    case 'image/jpg':
      return '.jpg';
    case 'application/pdf':
      return '.pdf';
    case 'image/webp':
      return '.webp';
    default:
      return null;
  }
}

function extensionFromUri(uri: string): string {
  const match = String(uri ?? '').match(/\.(jpe?g|png|pdf|webp)(\?|$)/i);
  return match ? `.${match[1]!.toLowerCase()}` : '.jpg';
}

export function proofFromAsset(asset: PickerAsset): PickedProof {
  const name = proofFileName(asset);
  return {
    uri: asset.uri,
    name,
    type: asset.mimeType ?? mimeForName(name),
    size: asset.fileSize ?? asset.size ?? undefined,
  };
}
