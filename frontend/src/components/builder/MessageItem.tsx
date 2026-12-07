import { useState } from 'react';
import { AlertTriangle, CheckCircle2, ChevronDown, ChevronRight, FileText, FolderOpen, Flag, PenLine, XCircle } from 'lucide-react';
import type { UiItem } from '@/lib/agent';

const TOOL_ICON: Record<string, typeof FileText> = {
  read_file: FileText,
  write_file: PenLine,
  list_files: FolderOpen,
  finish: Flag,
};

function keyArg(args: string): string {
  try {
    const parsed = JSON.parse(args || '{}');
    return parsed.path || parsed.summary || '';
  } catch {
    return '';
  }
}

function ToolCard({ item }: { item: Extract<UiItem, { kind: 'tool' }> }) {
  const [open, setOpen] = useState(false);
  const Icon = TOOL_ICON[item.name] ?? FileText;
  return (
    <div className="rounded-xl border border-white/10 bg-white/[0.03] text-sm" data-testid="tool-card">
      <button type="button" onClick={() => setOpen(!open)} className="flex w-full items-center gap-2 px-3 py-2 text-left">
        <Icon className="h-4 w-4 shrink-0 text-violet-300" />
        <span className="font-mono text-zinc-200">{item.name}</span>
        <span className="truncate text-zinc-400">{keyArg(item.args)}</span>
        <span className="ml-auto flex items-center gap-1">
          {item.ok ? (
            <CheckCircle2 className="h-4 w-4 text-emerald-400" aria-label="成功" />
          ) : (
            <XCircle className="h-4 w-4 text-red-400" aria-label="失败" />
          )}
          {open ? <ChevronDown className="h-4 w-4 text-zinc-400" /> : <ChevronRight className="h-4 w-4 text-zinc-400" />}
        </span>
      </button>
      {open && (
        <div className="space-y-2 border-t border-white/10 px-3 py-2">
          <pre className="max-h-40 overflow-auto whitespace-pre-wrap break-all font-mono text-xs text-zinc-400">{item.args}</pre>
          <pre className={`max-h-40 overflow-auto whitespace-pre-wrap break-all font-mono text-xs ${item.ok ? 'text-zinc-300' : 'text-red-300'}`}>
            {item.output}
          </pre>
        </div>
      )}
    </div>
  );
}

export function MessageItem({ item, onRetry }: { item: UiItem; onRetry?: () => void }) {
  switch (item.kind) {
    case 'user':
      return (
        <div className="ml-auto max-w-[85%] space-y-2 rounded-2xl rounded-br-md bg-violet-600/80 px-4 py-2.5 text-sm text-white">
          {item.images.length > 0 && (
            <div className="flex gap-1.5">
              {item.images.map((src) => (
                <img key={src} src={src} alt="附图" className="h-14 w-14 rounded-md object-cover" />
              ))}
            </div>
          )}
          <p className="whitespace-pre-wrap break-words">{item.text}</p>
        </div>
      );
    case 'assistant':
      return <p className="whitespace-pre-wrap break-words text-sm leading-relaxed text-zinc-200">{item.text}</p>;
    case 'tool':
      return <ToolCard item={item} />;
    case 'done':
      return (
        <div className="flex gap-2 rounded-xl border border-emerald-500/30 bg-emerald-500/10 px-3 py-2 text-sm text-emerald-200">
          <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0" />
          <p className="whitespace-pre-wrap">{item.text}</p>
        </div>
      );
    case 'error':
      return (
        <div role="alert" className="space-y-2 rounded-xl border border-red-500/30 bg-red-500/10 px-3 py-2 text-sm text-red-200">
          <div className="flex gap-2">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
            <p className="whitespace-pre-wrap break-words">{item.text}</p>
          </div>
          {onRetry && (
            <button type="button" onClick={onRetry} className="rounded-lg bg-red-500/80 px-3 py-1 text-xs font-medium text-white hover:bg-red-500">
              重试
            </button>
          )}
        </div>
      );
  }
}
