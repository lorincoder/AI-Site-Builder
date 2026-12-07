import { client } from './api';
import type { ProjectFile } from './preview';

export const MAX_STEPS = 25;
const MAX_IDLE_STEPS = 3;
const MAX_REPEAT_STEPS = 3;

export interface ToolCall {
  id: string;
  type: 'function';
  function: { name: string; arguments: string };
}

export interface LlmMessage {
  role: 'user' | 'assistant' | 'tool';
  content: string | null;
  images?: string[];
  tool_calls?: ToolCall[] | null;
  tool_call_id?: string;
}

export interface ToolResult {
  id: string;
  name: string;
  args: string;
  ok: boolean;
  output: string;
}

export interface StepResponse {
  assistant: LlmMessage;
  tool_results: ToolResult[];
  finished: boolean;
  summary: string;
}

export type UiItem =
  | { kind: 'user'; id: string; text: string; images: string[] }
  | { kind: 'assistant'; id: string; text: string }
  | { kind: 'tool'; id: string; name: string; args: string; ok: boolean; output: string }
  | { kind: 'done'; id: string; text: string }
  | { kind: 'error'; id: string; text: string };

export type LoopOutcome =
  | { status: 'done'; summary: string }
  | { status: 'reply'; text: string }
  | { status: 'error'; message: string }
  | { status: 'cancelled' };

export const uid = () => `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;

/** 没有拿到任何 HTTP 响应，说明请求根本没到达/没返回后端（后端没启动、进程重启、连接被代理掐断等）。 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const isConnectionError = (e: any): boolean => {
  if (e?.response) return false;
  const code = String(e?.code ?? '');
  const message = String(e?.message ?? '');
  return (
    code === 'ERR_NETWORK' ||
    code === 'ECONNABORTED' ||
    code === 'ETIMEDOUT' ||
    /network error|failed to fetch|econnreset|econnrefused|socket hang up|timeout/i.test(message)
  );
};

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const errorDetail = (e: any): string => {
  const detail = e?.data?.detail || e?.response?.data?.detail;
  if (typeof detail === 'string' && detail.trim()) return detail;
  const code = String(e?.code ?? '');
  const message = String(e?.message ?? '');
  if (code === 'ECONNABORTED' || /timeout/i.test(message)) return '请求超时，模型响应较慢，请点“重试”';
  if (isConnectionError(e)) return '连接后端失败，请确认本地后端服务已启动（默认 8000 端口），然后点“重试”';
  return message || '请求失败';
};

async function post<T>(url: string, data: unknown, timeout = 60_000): Promise<T> {
  const response = await client.apiCall.invoke({ url, method: 'POST', data, options: { timeout } });
  return response.data as T;
}

export const createProject = (title: string) => post<{ id: number }>('/api/v1/agent/projects', { title });

export const uploadImage = (projectId: number, name: string, dataUri: string) =>
  post<{ path: string }>('/api/v1/agent/upload', { project_id: projectId, name, data_uri: dataUri }, 120_000);

export const listFiles = async (projectId: number) =>
  (await post<{ files: ProjectFile[] }>('/api/v1/agent/files', { project_id: projectId })).files;

export const runStep = (projectId: number, messages: LlmMessage[]) =>
  post<StepResponse>('/api/v1/agent/step', { project_id: projectId, messages }, 600_000);

interface LoopCallbacks {
  onStep: (response: StepResponse) => void;
  isCancelled: () => boolean;
  step?: typeof runStep;
}

/**
 * Agent loop: call the model step by step until it calls `finish`.
 * Guards: max steps, repeated "no tool call" replies, and identical repeated tool calls.
 * `history` is mutated in place so a later retry can continue from the same context.
 *
 * 如果模型在这一轮里一次工具都没调用，只回了一段文字，说明这是普通对话（打招呼、提问等），
 * 直接结束本轮，按传统对话展示，不再逼它去调用工具。
 */
export async function runAgentLoop(projectId: number, history: LlmMessage[], cb: LoopCallbacks): Promise<LoopOutcome> {
  const step = cb.step ?? runStep;
  let idle = 0;
  let acted = false;
  let lastSignature = '';
  let repeat = 0;
  let retried = false;
  for (let i = 0; i < MAX_STEPS; i++) {
    if (cb.isCancelled()) return { status: 'cancelled' };
    let response: StepResponse;
    try {
      response = await step(projectId, history);
    } catch (e) {
      // 连接类故障（后端没启动、进程刚重启、代理断连）先自动重试一次，避免直接甩一句 Network Error
      if (!retried && isConnectionError(e)) {
        retried = true;
        await new Promise((resolve) => setTimeout(resolve, 1200));
        i -= 1;
        continue;
      }
      return { status: 'error', message: isConnectionError(e) ? errorDetail(e) : `模型调用失败：${errorDetail(e)}` };
    }
    retried = false;
    if (cb.isCancelled()) return { status: 'cancelled' };

    history.push(response.assistant);
    for (const result of response.tool_results) {
      history.push({
        role: 'tool',
        tool_call_id: result.id,
        content: JSON.stringify({ ok: result.ok, output: result.output }),
      });
    }
    cb.onStep(response);
    if (response.finished) return { status: 'done', summary: response.summary };

    if (response.tool_results.length === 0) {
      const text = (response.assistant.content ?? '').trim();
      if (!acted) return { status: 'reply', text };
      idle += 1;
      if (idle >= MAX_IDLE_STEPS) return { status: 'error', message: '模型连续 3 次没有调用工具，已停止' };
      history.push({ role: 'user', content: '如果任务已完成请调用 finish，否则继续使用工具完成任务。' });
      continue;
    }
    acted = true;
    idle = 0;
    const signature = response.tool_results.map((r) => `${r.name}:${r.args}`).join('|');
    repeat = signature === lastSignature ? repeat + 1 : 1;
    lastSignature = signature;
    if (repeat >= MAX_REPEAT_STEPS) {
      return { status: 'error', message: '检测到连续 3 次相同的工具调用，已停止以防死循环' };
    }
  }
  return { status: 'error', message: `超过最大步数 ${MAX_STEPS}，已停止` };
}

/** Make the history valid to continue after an error (the model must not see a dangling assistant turn). */
export function prepareContinue(history: LlmMessage[]): void {
  const last = history[history.length - 1];
  if (!last || last.role === 'assistant') {
    history.push({ role: 'user', content: '请继续完成任务，完成后调用 finish。' });
  }
}
