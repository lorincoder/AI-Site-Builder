export const MAX_IMAGES = 3;
export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
export const ALLOWED_IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'];

export interface FileLike {
  name: string;
  type: string;
  size: number;
}

export const MSG_TOO_MANY = '每条消息最多 3 张图片';
export const msgBadType = (name: string) => `「${name}」格式不支持，仅支持 PNG / JPG / WebP / GIF`;
export const msgTooLarge = (name: string) => `「${name}」超过 5MB，单张图片不能超过 5MB`;

/** Validate newly picked files against the per-message image rules. */
export function validateSelection<T extends FileLike>(
  existingCount: number,
  files: T[],
): { accepted: T[]; errors: string[] } {
  const accepted: T[] = [];
  const errors: string[] = [];
  const pushError = (msg: string) => {
    if (!errors.includes(msg)) errors.push(msg);
  };
  for (const file of files) {
    if (!ALLOWED_IMAGE_TYPES.includes(file.type)) {
      pushError(msgBadType(file.name));
      continue;
    }
    if (file.size > MAX_IMAGE_BYTES) {
      pushError(msgTooLarge(file.name));
      continue;
    }
    if (existingCount + accepted.length >= MAX_IMAGES) {
      pushError(MSG_TOO_MANY);
      continue;
    }
    accepted.push(file);
  }
  return { accepted, errors };
}
