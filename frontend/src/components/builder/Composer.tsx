import { useState } from 'react';
import { ArrowUp, Loader2 } from 'lucide-react';
import { addFiles, ThumbnailStrip, UploadButton, type PendingImage } from './ImageUploader';

interface Props {
  placeholder: string;
  busy?: boolean;
  large?: boolean;
  initialText?: string;
  onSubmit: (text: string, images: PendingImage[]) => Promise<boolean> | boolean;
}

export function Composer({ placeholder, busy, large, initialText = '', onSubmit }: Props) {
  const [text, setText] = useState(initialText);
  const [images, setImages] = useState<PendingImage[]>([]);
  const [errors, setErrors] = useState<string[]>([]);
  const canSend = !busy && text.trim().length > 0;

  const submit = async () => {
    if (!canSend) return;
    const ok = await onSubmit(text.trim(), images);
    if (ok) {
      setText('');
      setImages([]);
      setErrors([]);
    }
  };

  return (
    <div className="rounded-2xl border border-white/10 bg-[#15151F] shadow-xl focus-within:border-violet-500/60">
      <ThumbnailStrip images={images} onChange={setImages} errors={errors} onErrors={setErrors} />
      <textarea
        value={text}
        disabled={busy}
        rows={large ? 4 : 2}
        placeholder={placeholder}
        aria-label="需求输入"
        onChange={(e) => setText(e.target.value)}
        onPaste={(e) => {
          const files = Array.from(e.clipboardData.files);
          if (files.length === 0) return;
          e.preventDefault();
          const { next, errors: errs } = addFiles(images, files);
          setImages(next);
          setErrors(errs);
        }}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
            e.preventDefault();
            void submit();
          }
        }}
        className={`w-full resize-none bg-transparent px-4 pt-3 text-zinc-100 placeholder:text-zinc-500 focus:outline-none disabled:opacity-60 ${large ? 'text-base' : 'text-sm'}`}
      />
      <div className="flex items-center justify-between px-2 pb-2">
        <UploadButton images={images} onChange={setImages} onErrors={setErrors} disabled={busy} />
        <button
          type="button"
          aria-label="发送"
          onClick={() => void submit()}
          disabled={!canSend}
          className="flex h-9 items-center gap-1 rounded-xl bg-gradient-to-r from-violet-500 to-blue-500 px-4 text-sm font-medium text-white disabled:cursor-not-allowed disabled:opacity-40"
        >
          {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <ArrowUp className="h-4 w-4" />}
          {large ? '开始' : '发送'}
        </button>
      </div>
    </div>
  );
}
