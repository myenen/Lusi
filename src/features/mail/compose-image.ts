// Match the decoded inline image budget in the mail core.
const maxInlineBytes = 512 * 1024;
const maxOriginalBytes = 20 * 1024 * 1024;

export function transferredFiles(data: DataTransfer) {
  const files = Array.from(data.files ?? []);
  return files.length ? files : Array.from(data.items ?? []).flatMap((item) => {
    const file = item.kind === 'file' ? item.getAsFile() : null;
    return file ? [file] : [];
  });
}

function remainingBytes(html: string) {
  let remaining = maxInlineBytes;
  for (const [, payload] of html.matchAll(/data:image\/(?:png|jpeg|gif);base64,([a-z0-9+/]+)(={0,2})/gi)) {
    remaining -= Math.floor(payload.length * 3 / 4);
  }
  return remaining;
}

async function fitImage(file: File, budget: number) {
  if (!file.size || file.size > maxOriginalBytes || budget < 1) throw new Error('Invalid image size');
  const header = new Uint8Array(await file.slice(0, 8).arrayBuffer());
  const signature = Array.from(header, (byte) => byte.toString(16).padStart(2, '0')).join('');
  const type = signature.startsWith('89504e470d0a1a0a') ? 'image/png'
    : signature.startsWith('ffd8ff') ? 'image/jpeg'
    : /^47494638(?:37|39)61/.test(signature) ? 'image/gif' : undefined;
  if (!type) throw new Error('Unsupported image');
  const image = file.slice(0, file.size, type);
  if (image.size <= budget) return image;
  if (type === 'image/gif') throw new Error('GIF exceeds inline image budget');

  const bitmap = await createImageBitmap(image);
  try {
    const canvas = document.createElement('canvas');
    const context = canvas.getContext('2d');
    if (!context) throw new Error('Image resizing unavailable');
    let scale = Math.min(1, 1600 / Math.max(bitmap.width, bitmap.height));
    for (let attempt = 0; attempt < 8; attempt++, scale *= 0.72) {
      canvas.width = Math.max(1, Math.round(bitmap.width * scale));
      canvas.height = Math.max(1, Math.round(bitmap.height * scale));
      context.fillStyle = '#fff';
      context.fillRect(0, 0, canvas.width, canvas.height);
      context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
      const resized = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.88));
      if (resized && resized.size <= budget) return resized;
    }
    throw new Error('Image exceeds inline image budget');
  } finally {
    bitmap.close();
  }
}

function readDataUrl(image: Blob) {
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => typeof reader.result === 'string' ? resolve(reader.result) : reject(reader.error);
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(image);
  });
}

export async function inlineImageMarkup(files: File[], html: string, defaultAlt: string) {
  let budget = remainingBytes(html);
  const fragment = document.createElement('div');
  for (const file of files) {
    const image = await fitImage(file, budget);
    budget -= image.size;
    const element = document.createElement('img');
    element.alt = file.name.replace(/\.[^.]+$/, '') || defaultAlt;
    element.src = await readDataUrl(image);
    fragment.append(element);
  }
  const markup = fragment.innerHTML;
  if (new TextEncoder().encode(html + markup).length > 1024 * 1024) throw new Error('HTML body too large');
  return markup;
}
