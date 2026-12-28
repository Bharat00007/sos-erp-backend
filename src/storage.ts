import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Vercel functions can only write to /tmp. Local development keeps the
// existing uploads folder. Use a shared root so static serving and multer
// agree on the same path in both environments.
export const uploadsDir = process.env.VERCEL
  ? path.join(os.tmpdir(), 'sos-katol-uploads')
  : path.resolve(process.cwd(), 'uploads');
export const docsDir = path.join(uploadsDir, 'docs');
export const photosDir = path.join(uploadsDir, 'photos');
export const studentsDir = path.join(uploadsDir, 'students');

for (const directory of [uploadsDir, docsDir, photosDir, studentsDir]) {
  fs.mkdirSync(directory, { recursive: true });
}

// Teacher photos live in a private Supabase bucket, because files written on
// Vercel are lost when the function instance ends.
function photoStorage() {
  const origin = process.env.SUPABASE_URL?.replace(/\/$/, '');
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!origin || !key) return undefined;
  return {
    base: `${origin}/storage/v1`,
    bucket: process.env.SUPABASE_STORAGE_BUCKET || 'sos-katol-uploads',
    headers: { apikey: key, Authorization: `Bearer ${key}` }
  };
}

/** Uploads a photo and returns its object path, which is what the database stores. */
export async function savePhoto(objectPath: string, body: Buffer, contentType: string): Promise<string> {
  const storage = photoStorage();
  if (!storage) throw Object.assign(new Error('Supabase Storage is not configured on the backend.'), { status: 503 });
  const { base, bucket, headers } = storage;
  const upload = () => fetch(`${base}/object/${encodeURIComponent(bucket)}/${objectPath.split('/').map(encodeURIComponent).join('/')}`, {
    method: 'POST', headers: { ...headers, 'Content-Type': contentType, 'x-upsert': 'false' }, body: new Blob([new Uint8Array(body)])
  });
  let stored = await upload();
  if (!stored.ok && (await fetch(`${base}/bucket/${encodeURIComponent(bucket)}`, { headers })).status !== 200) {
    // First photo: create the private bucket, then try once more.
    await fetch(`${base}/bucket`, {
      method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: bucket, name: bucket, public: false })
    });
    stored = await upload();
  }
  if (!stored.ok) {
    console.error('Photo upload to Supabase Storage failed:', stored.status, await stored.text());
    throw Object.assign(new Error('The photo could not be stored. Please try again.'), { status: 502 });
  }
  return objectPath;
}

/** Replaces stored object paths with temporary links. Older /uploads and https values stay as they are. */
export async function withPhotoLinks<T extends { image_url: string }>(photos: T[]): Promise<Array<Omit<T, 'image_url'> & { image_url: string | null }>> {
  const isObjectPath = (value: string) => !value.startsWith('/') && !value.startsWith('http');
  const paths = photos.map((photo) => photo.image_url).filter(isObjectPath);
  const links = new Map<string, string>();
  const storage = photoStorage();
  if (paths.length && storage) {
    try {
      const response = await fetch(`${storage.base}/object/sign/${encodeURIComponent(storage.bucket)}`, {
        method: 'POST', headers: { ...storage.headers, 'Content-Type': 'application/json' }, body: JSON.stringify({ expiresIn: 86400, paths })
      });
      if (!response.ok) throw new Error(`Supabase Storage returned ${response.status}`);
      for (const item of await response.json() as Array<{ path: string; signedURL?: string | null }>) {
        if (item.signedURL) links.set(item.path, `${storage.base}${item.signedURL}`);
      }
    } catch (error) {
      // The photo details are still useful without the pictures.
      console.error('Photo links could not be created:', error);
    }
  }
  return photos.map((photo) => isObjectPath(photo.image_url) ? { ...photo, image_url: links.get(photo.image_url) ?? null } : photo);
}
