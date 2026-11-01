import { useCallback } from 'react';
import * as ImagePicker from 'expo-image-picker';
import { appAlert } from '@/lib/appDialog';
import { proofFromAsset, type PickedProof } from '@/lib/proofPicker';

/**
 * Pick a photo for a support report, from camera or library, through PulsePay's own dialog.
 * Resolves null when the customer cancels or refuses permission.
 */
export function useAttachmentPicker() {
  const pickFrom = useCallback(async (source: 'camera' | 'library'): Promise<PickedProof | null> => {
    const permission =
      source === 'camera'
        ? await ImagePicker.requestCameraPermissionsAsync()
        : await ImagePicker.requestMediaLibraryPermissionsAsync();
    if (!permission.granted) {
      appAlert(
        source === 'camera' ? 'Camera access needed' : 'Photo access needed',
        source === 'camera'
          ? 'PulsePay needs your camera to photograph what went wrong. You can enable it in Settings.'
          : 'PulsePay needs access to your photos to attach a screenshot. You can enable it in Settings.',
      );
      return null;
    }
    const result =
      source === 'camera'
        ? await ImagePicker.launchCameraAsync({ quality: 0.7 })
        : await ImagePicker.launchImageLibraryAsync({ mediaTypes: ['images'], quality: 0.7, allowsMultipleSelection: false });
    if (result.canceled || !result.assets?.length) return null;
    const picked = proofFromAsset(result.assets[0]!);
    return { ...picked, name: picked.name.replace(/^correction-proof/, 'report-attachment') };
  }, []);

  return useCallback(
    () =>
      new Promise<PickedProof | null>((resolve) => {
        appAlert(
          'Attach a photo',
          'A screenshot of the error, a debit alert or a receipt helps us resolve this faster.',
          [
            { text: 'Take a photo', onPress: () => void pickFrom('camera').then(resolve) },
            { text: 'Choose a photo', onPress: () => void pickFrom('library').then(resolve) },
            { text: 'Cancel', style: 'cancel', onPress: () => resolve(null) },
          ],
          { icon: 'paperclip' },
        );
      }),
    [pickFrom],
  );
}
