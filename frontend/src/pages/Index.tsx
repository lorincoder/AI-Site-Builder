import { useEffect, useMemo, useRef, useState } from 'react';
import { ArrowLeft, Loader2, PanelRightClose, PanelRightOpen, RotateCw, Sparkles } from 'lucide-react';
import { Composer } from '@/components/builder/Composer';
import { DownloadProjectButton } from '@/components/builder/DownloadProjectButton';
import { MessageItem } from '@/components/builder/MessageItem';
import type { PendingImage } from '@/components/builder/ImageUploader';
import { Button } from '@/components/ui/button';
import {
  createProject,
  errorDetail,
  listFiles,
  prepareContinue,
  runAgentLoop,
  uid,
  uploadImage,
  type LlmMessage,
  type UiItem,
} from '@/lib/agent';
import { buildSrcDoc, type ProjectFile } from '@/lib/preview';

const EXAMPLES = ['做一个待办清单', '做一个个人简历页', '做一个计算器', '做一个贪吃蛇小游戏'];

type Status = 'idle' | 'running' | 'done' | 'error';
type PreviewState = 'unopened' | 'open' | 'collapsed';

interface ActiveProject {
  id: number;
  previewRequest: number;
  previewToggles: number;
  run: number;
}

const fileToDataUri = (file: File) =>
  new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(new Error('读取图片失败'));
    reader.readAsDataURL(file);
  });

const STATUS_LABEL: Record<Status, string> = { idle: '空闲', running: '生成中', done: '已完成', error: '出错' };
const STATUS_STYLE: Record<Status, string> = {
  idle: 'bg-zinc-700 text-zinc-200',
  running: 'bg-amber-500/20 text-amber-300',
  done: 'bg-emerald-500/20 text-emerald-300',
  error: 'bg-red-500/20 text-red-300',
};

export default function Index() {
  const [projectId, setProjectId] = useState<number | null>(null);
  const [items, setItems] = useState<UiItem[]>([]);
  const [status, setStatus] = useState<Status>('idle');
  const [files, setFiles] = useState<ProjectFile[]>([]);
  const [previewKey, setPreviewKey] = useState(0);
  const [previewState, setPreviewState] = useState<PreviewState>('unopened');
  const [homeDraft, setHomeDraft] = useState('');
  const [homeBusy, setHomeBusy] = useState(false);
  const historyRef = useRef<LlmMessage[]>([]);
  const mountedRef = useRef(true);
  const activeProjectRef = useRef<ActiveProject | null>(null);
  const listRef = useRef<HTMLDivElement>(null);

  const previewOpen = previewState === 'open';
  const previewMounted = previewState !== 'unopened';
  const srcDoc = useMemo(() => (previewMounted ? buildSrcDoc(files) : ''), [files, previewMounted]);

  useEffect(() => {
    const list = listRef.current;
    if (list) list.scrollTo({ top: list.scrollHeight });
  }, [items, status, previewOpen]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const isActive = (project: ActiveProject) => mountedRef.current && activeProjectRef.current === project;

  const refreshPreview = async (id: number) => {
    const project = activeProjectRef.current;
    if (project?.id !== id) return false;

    const request = ++project.previewRequest;
    const isCurrent = () => isActive(project) && request === project.previewRequest;

    try {
      const nextFiles = await listFiles(id);
      if (!isCurrent()) return false;
      setFiles(nextFiles);
      setPreviewKey((k) => k + 1);
      return nextFiles.length > 0;
    } catch (e) {
      if (isCurrent()) {
        setItems((prev) => [...prev, { kind: 'error', id: uid(), text: `预览加载失败：${errorDetail(e)}` }]);
      }
      return false;
    }
  };

  const runLoop = async (id: number) => {
    const project = activeProjectRef.current;
    if (project?.id !== id) return;

    const run = ++project.run;
    const isCurrentRun = () => isActive(project) && project.run === run;
    const previewToggles = project.previewToggles;
    let revealedPreview = false;
    setStatus('running');
    const outcome = await runAgentLoop(id, historyRef.current, {
      isCancelled: () => !isCurrentRun(),
      onStep: (res) => {
        const added: UiItem[] = [];
        if (res.assistant.content) added.push({ kind: 'assistant', id: uid(), text: res.assistant.content });
        for (const r of res.tool_results) {
          // finish 的结论已经用下面的完成提示展示，不再重复渲染一张工具卡片
          if (r.name === 'finish' && r.ok) continue;
          added.push({ kind: 'tool', id: r.id || uid(), name: r.name, args: r.args, ok: r.ok, output: r.output });
        }
        if (added.length) setItems((prev) => [...prev, ...added]);
        if (res.tool_results.some((r) => r.ok && r.name === 'write_file')) {
          void refreshPreview(id).then((loaded) => {
            if (loaded && !revealedPreview && isCurrentRun() && project.previewToggles === previewToggles) {
              revealedPreview = true;
              setPreviewState('open');
            }
          });
        }
      },
    });
    if (outcome.status === 'cancelled' || !isCurrentRun()) return;
    if (outcome.status === 'reply') {
      // 纯对话：只保留模型的一句话回复，不追加“完成”提示
      if (!outcome.text) {
        setItems((prev) => [...prev, { kind: 'assistant', id: uid(), text: '（模型没有返回内容，请再试一次）' }]);
      }
      setStatus('idle');
      return;
    }
    if (outcome.status === 'done') {
      setItems((prev) => [...prev, { kind: 'done', id: uid(), text: outcome.summary }]);
      setStatus('done');
    } else {
      setItems((prev) => [...prev, { kind: 'error', id: uid(), text: outcome.message }]);
      setStatus('error');
    }
  };

  const send = async (id: number, text: string, images: PendingImage[]): Promise<boolean> => {
    const project = activeProjectRef.current;
    if (project?.id !== id) return false;

    setStatus('running');
    let paths: string[] = [];
    try {
      paths = await Promise.all(
        images.map(async (img) => (await uploadImage(id, img.file.name, await fileToDataUri(img.file))).path),
      );
    } catch (e) {
      if (!isActive(project)) return false;
      setItems((prev) => [...prev, { kind: 'error', id: uid(), text: `图片上传失败：${errorDetail(e)}` }]);
      setStatus('error');
      return false;
    }
    if (!isActive(project)) return false;
    setItems((prev) => [...prev, { kind: 'user', id: uid(), text, images: images.map((i) => i.url) }]);
    historyRef.current.push({ role: 'user', content: text, images: paths.length ? paths : undefined });
    void runLoop(id);
    return true;
  };

  const startFromHome = async (text: string, images: PendingImage[]) => {
    setHomeBusy(true);
    try {
      const { id } = await createProject(text.slice(0, 40));
      if (!mountedRef.current) return false;
      activeProjectRef.current = { id, previewRequest: 0, previewToggles: 0, run: 0 };
      historyRef.current = [];
      setPreviewState('unopened');
      setStatus('running');
      setProjectId(id);
      await refreshPreview(id);
      return await send(id, text, images);
    } catch (e) {
      if (mountedRef.current) {
        setItems([{ kind: 'error', id: uid(), text: `创建项目失败：${errorDetail(e)}` }]);
      }
      return false;
    } finally {
      if (mountedRef.current) setHomeBusy(false);
    }
  };

  const retry = () => {
    if (projectId === null) return;
    prepareContinue(historyRef.current);
    void runLoop(projectId);
  };

  const backHome = () => {
    activeProjectRef.current = null;
    setProjectId(null);
    setItems([]);
    setFiles([]);
    setStatus('idle');
    setPreviewState('unopened');
    historyRef.current = [];
  };

  const togglePreview = () => {
    const project = activeProjectRef.current;
    if (!project) return;

    project.previewToggles += 1;
    setPreviewState((current) => (current === 'open' ? 'collapsed' : 'open'));
  };

  if (projectId === null) {
    return (
      <main className="flex min-h-screen flex-col bg-[#0B0B12] text-zinc-100">
        <header className="flex items-center gap-2 px-6 py-4 text-sm font-semibold">
          <Sparkles className="h-5 w-5 text-violet-400" /> AI Site Builder
        </header>
        <section className="mx-auto flex w-full max-w-3xl flex-1 flex-col justify-center px-6 pb-24">
          <h1 className="mb-3 text-center text-4xl font-bold tracking-tight md:text-5xl">
            用一句话，生成一个
            <span className="bg-gradient-to-r from-violet-400 to-blue-400 bg-clip-text text-transparent">可运行的网页</span>
          </h1>
          <p className="mb-8 text-center text-zinc-400">描述需求或附上参考图片，AI 会边做边展示每一步，并实时预览结果。</p>
          <Composer
            key={homeDraft}
            large
            initialText={homeDraft}
            busy={homeBusy}
            placeholder="描述你想做的网页，例如：一个待办清单，可以添加、勾选和删除任务……"
            onSubmit={startFromHome}
          />
          <div className="mt-4 flex flex-wrap justify-center gap-2">
            {EXAMPLES.map((ex) => (
              <button
                key={ex}
                type="button"
                onClick={() => setHomeDraft(ex)}
                className="rounded-full border border-white/10 bg-white/5 px-3 py-1 text-sm text-zinc-300 hover:bg-white/10"
              >
                {ex}
              </button>
            ))}
          </div>
          {items.map((item) => (
            <div key={item.id} className="mt-4">
              <MessageItem item={item} />
            </div>
          ))}
        </section>
      </main>
    );
  }

  const chat = (
    <section className="flex h-full min-h-0 flex-col bg-[#0B0B12]">
      <div ref={listRef} className="flex-1 space-y-3 overflow-y-auto p-4 motion-safe:scroll-smooth" data-testid="message-list">
        {items.map((item, index) => (
          <MessageItem
            key={item.id}
            item={item}
            onRetry={item.kind === 'error' && index === items.length - 1 && status === 'error' ? retry : undefined}
          />
        ))}
        {status === 'running' && (
          <div className="flex items-center gap-2 text-sm text-amber-300">
            <Loader2 className="h-4 w-4 motion-safe:animate-spin" /> AI 正在思考……
          </div>
        )}
      </div>
      <div className="p-3">
        <Composer
          busy={status === 'running'}
          placeholder="继续描述修改，例如：改成深色主题"
          onSubmit={(text, images) => send(projectId, text, images)}
        />
      </div>
    </section>
  );

  const preview = (
    <section className="flex h-full min-h-0 flex-col bg-[#15151F]">
      <div className="dark flex items-center gap-2 border-b border-white/10 px-4 py-2 text-sm text-zinc-400">
        <span className="shrink-0 font-medium text-zinc-200">预览</span>
        <span className="min-w-0 flex-1 truncate">项目 #{projectId} / index.html</span>
        <DownloadProjectButton key={projectId} projectId={projectId} disabled={files.length === 0} />
        <button
          type="button"
          onClick={() => void refreshPreview(projectId)}
          className="flex shrink-0 items-center gap-1 whitespace-nowrap rounded-lg px-2 py-1 text-zinc-300 hover:bg-white/10"
        >
          <RotateCw className="h-4 w-4" /> 刷新
        </button>
      </div>
      <div className="relative flex-1 bg-white">
        {srcDoc ? (
          <iframe
            key={previewKey}
            title="生成结果预览"
            srcDoc={srcDoc}
            sandbox="allow-scripts allow-forms allow-modals"
            className="h-full w-full border-0"
          />
        ) : (
          <div className="flex h-full items-center justify-center bg-[#15151F] text-sm text-zinc-500">生成完成后在此预览</div>
        )}
        {status === 'running' && (
          <div className="absolute right-3 top-3 flex items-center gap-1 rounded-full bg-black/70 px-3 py-1 text-xs text-amber-300">
            <Loader2 className="h-3 w-3 motion-safe:animate-spin" /> 构建中…
          </div>
        )}
      </div>
    </section>
  );

  return (
    <main className="flex h-screen flex-col bg-[#0B0B12] text-zinc-100">
      <header className="flex items-center gap-3 border-b border-white/10 px-4 py-2.5">
        <button type="button" onClick={backHome} aria-label="返回首页" className="rounded-lg p-1 hover:bg-white/10">
          <ArrowLeft className="h-4 w-4" />
        </button>
        <span className="flex items-center gap-2 text-sm font-semibold">
          <Sparkles className="h-4 w-4 text-violet-400" /> AI Site Builder
        </span>
        <span className={`rounded-full px-2 py-0.5 text-xs ${STATUS_STYLE[status]}`} data-testid="status-badge">
          {STATUS_LABEL[status]}
        </span>
        <Button
          aria-controls="project-preview"
          aria-expanded={previewOpen}
          aria-label={previewOpen ? '收起预览' : '展开预览'}
          className="dark ml-auto shrink-0"
          onClick={togglePreview}
          size="icon"
          title={previewOpen ? '收起预览' : '展开预览'}
          type="button"
          variant="ghost"
        >
          {previewOpen ? <PanelRightClose aria-hidden="true" /> : <PanelRightOpen aria-hidden="true" />}
        </Button>
      </header>
      <div className={`min-h-0 flex-1 ${previewOpen ? 'md:grid md:grid-cols-[420px_minmax(0,1fr)]' : ''}`}>
        <div
          className={previewOpen
            ? 'hidden min-h-0 min-w-0 border-white/10 md:block md:border-r'
            : 'mx-auto h-full min-h-0 w-full max-w-3xl'}
        >
          {chat}
        </div>
        <div id="project-preview" className={previewOpen ? 'h-full min-h-0 min-w-0' : 'hidden'}>
          {previewMounted ? preview : null}
        </div>
      </div>
    </main>
  );
}
