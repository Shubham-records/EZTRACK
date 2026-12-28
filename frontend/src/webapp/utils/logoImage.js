const MAX_SIDE = 800;

/**
 * Convert a picked logo to a small PNG file.
 * The server rejects large files and files whose content does not match the extension.
 */
export async function prepareLogoFile(file) {
    const url = URL.createObjectURL(file);
    try {
        const img = await new Promise((resolve, reject) => {
            const el = new Image();
            el.onload = () => resolve(el);
            el.onerror = () => reject(new Error('The logo file is not a valid image. Choose a different file.'));
            el.src = url;
        });
        const scale = Math.min(MAX_SIDE / img.naturalWidth, MAX_SIDE / img.naturalHeight, 1);
        const canvas = document.createElement('canvas');
        canvas.width = Math.max(1, Math.round(img.naturalWidth * scale));
        canvas.height = Math.max(1, Math.round(img.naturalHeight * scale));
        canvas.getContext('2d').drawImage(img, 0, 0, canvas.width, canvas.height);
        const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/png'));
        if (!blob) throw new Error('Could not process the logo. Choose a different file.');
        return new File([blob], 'logo.png', { type: 'image/png' });
    } finally {
        URL.revokeObjectURL(url);
    }
}
