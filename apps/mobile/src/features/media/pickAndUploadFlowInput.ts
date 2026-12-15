import type { MobileFlowInputField } from '../flows/flowStore';
import { readPickedFileBytes, selectDocumentFile, selectPhotoFromLibrary } from './pickerClient';
import { cleanupPreprocessedTempUri, preprocessMobileImageForUpload } from './uploadImagePreprocess';

export interface PickAndUploadFlowInputResult {
  id: string;
  name: string;
}

/**
 * Picks a photo or document for a Flow input field, applies Mobile upload image preprocessing
 * when applicable, uploads the bytes to the Host, and deterministically cleans up temp files.
 */
export async function pickAndUploadFlowInputFile(params: {
  field: Pick<MobileFlowInputField, 'name' | 'type'>;
  flowId: string;
  onUploadStart?: () => void;
  uploadAttachment: (
    owner: { kind: 'flow'; id: string },
    file: { name: string; mimeType: string; bytes: Uint8Array },
  ) => Promise<{ id: string; name: string }>;
}): Promise<PickAndUploadFlowInputResult | null> {
  const picked = params.field.type === 'image' ? await selectPhotoFromLibrary() : await selectDocumentFile();
  if (!picked) return null;

  params.onUploadStart?.();
  let tempUri: string | undefined;
  try {
    const prepared =
      params.field.type === 'image'
        ? await preprocessMobileImageForUpload({
            uri: picked.uri,
            name: picked.name,
            mimeType: picked.mimeType,
            size: picked.fileSize,
            width: picked.width,
            height: picked.height,
            skipUploadPreprocess: picked.skipUploadPreprocess,
          })
        : { uri: picked.uri, name: picked.name, mimeType: picked.mimeType, isTempOutput: false };
    if (prepared.isTempOutput) tempUri = prepared.uri;
    const bytes = await readPickedFileBytes(prepared.uri);
    const uploaded = await params.uploadAttachment(
      { kind: 'flow', id: params.flowId },
      { name: prepared.name, mimeType: prepared.mimeType, bytes },
    );
    return { id: uploaded.id, name: uploaded.name };
  } finally {
    if (tempUri) void cleanupPreprocessedTempUri(tempUri);
  }
}
