import { requireOptionalNativeModule } from 'expo-modules-core';

const EztrackWhatsApp = requireOptionalNativeModule('EztrackWhatsApp');

/**
 * Resize a local image to maxWidth and return a PNG or JPEG data URL.
 */
export async function resizeSignatureImage(uri, maxWidth = 480, maxChars = 200000) {
  if (!EztrackWhatsApp?.resizeSignatureImage) {
    return null;
  }
  return await EztrackWhatsApp.resizeSignatureImage(uri, maxWidth, maxChars);
}

export default EztrackWhatsApp;
