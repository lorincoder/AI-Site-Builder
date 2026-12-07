import { useRef } from 'react';
import { ImagePlus, X } from 'lucide-react';
import { ALLOWED_IMAGE_TYPES, MAX_IMAGES, validateSelection } from '@/lib/imageRules';

export interface PendingImage {
  id: string;
  file: File;
  url: string;
}

interface Props {
  images: PendingImage[];
  onChange: (images: PendingImage[]) => void;
  errors: string[];
  onErrors: (errors: string[]) => void;
  disabled?: boolean;
}

export function addFiles(images: PendingImage[], files: File[]) {
  const { accepted, errors } = validateSelection(images.length, files);
  const added = accepted.map((file) => ({
    id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    file,
    url: URL.createObjectURL(file),
  }));
  return { next: [...images, ...added], errors };
}

export function UploadButton({ images, onChange, onErrors, disabled }: Omit<Props, 'errors'>) {
  const inputRef = useRef<HTMLInputElement>(null);
  const full = images.length >= MAX_IMAGES;
  return (
    <>
      <button
        type="button"
        aria-label="上传图片"
        title={full ? '每条消息最多 3 张图片' : '上传图片（PNG/JPG/WebP/GIF，≤5MB）'}
        disabled={disabled || full}
        onClick={() => inputRef.current?.click()}
        className="flex h-9 w-9 items-center justify-center rounded-lg text-zinc-300 hover:bg-white/10 disabled:cursor-not-allowed disabled:opacity-40"
      >
        <ImagePlus className="h-5 w-5" />
      </button>
      <input
        ref={inputRef}
        data-testid="file-input"
        type="file"
        multiple
        accept={ALLOWED_IMAGE_TYPES.join(',')}
        className="hidden"
        onChange={(e) => {
          const files = Array.from(e.target.files ?? []);
          e.target.value = '';
          const { next, errors } = addFiles(images, files);
          onChange(next);
          onErrors(errors);
        }}
      />
    </>
  );
}

export function ThumbnailStrip({ images, onChange, errors, onErrors }: Omit<Props, 'disabled'>) {
  if (images.length === 0 && errors.length === 0) return null;
  return (
    <div className="space-y-2 px-3 pt-3">
      {images.length > 0 && (
        <div className="flex items-center gap-2">
          {images.map((img) => (
            <div key={img.id} className="relative h-16 w-16 overflow-hidden rounded-lg border border-white/10">
              <img src={img.url} alt={img.file.name} className="h-full w-full object-cover" />
              <button
                type="button"
                aria-label={`删除 ${img.file.name}`}
                onClick={() => {
                  URL.revokeObjectURL(img.url);
                  onChange(images.filter((i) => i.id !== img.id));
                  onErrors([]);
                }}
                className="absolute right-0.5 top-0.5 flex h-5 w-5 items-center justify-center rounded-full bg-black/70 text-white hover:bg-black"
              >
                <X className="h-3 w-3" />
              </button>
            </div>
          ))}
          <span className="text-xs text-zinc-400" data-testid="image-count">
            {images.length}/{MAX_IMAGES}
          </span>
        </div>
      )}
      {errors.map((err) => (
        <p key={err} role="alert" className="text-xs text-red-400">
          ⚠ {err}
        </p>
      ))}
    </div>
  );
}
