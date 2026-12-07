import { validateSelection, MSG_TOO_MANY } from '../src/lib/imageRules';
import { buildSrcDoc } from '../src/lib/preview';
import { runAgentLoop, prepareContinue, MAX_STEPS, type LlmMessage, type StepResponse } from '../src/lib/agent';

const results: [string, string, boolean][] = [];
const check = (id: string, name: string, cond: boolean) => {
  results.push([id, name, cond]);
  console.log(`[${cond ? 'PASS' : 'FAIL'}] ${id} ${name}`);
};
const f = (name: string, type: string, size = 1000) => ({ name, type, size });

let r = validateSelection(0, [f('a.png', 'image/png'), f('b.jpg', 'image/jpeg'), f('c.webp', 'image/webp')]);
check('T-UI-UP-01', '选择 3 张合规图片全部接受', r.accepted.length === 3 && r.errors.length === 0);
r = validateSelection(0, [1, 2, 3, 4].map((i) => f(`${i}.png`, 'image/png')));
check('T-UI-UP-02', '一次选 4 张只保留 3 张并提示', r.accepted.length === 3 && r.errors.includes(MSG_TOO_MANY));
r = validateSelection(3, [f('d.gif', 'image/gif')]);
check('T-UI-UP-03', '已有 3 张再追加被拒绝', r.accepted.length === 0 && r.errors.includes(MSG_TOO_MANY));
r = validateSelection(0, [f('a.pdf', 'application/pdf'), f('b.svg', 'image/svg+xml')]);
check('T-UI-UP-04', 'PDF/SVG 格式被拒绝并提示', r.accepted.length === 0 && r.errors.length === 2 && r.errors[0].includes('格式不支持'));
r = validateSelection(0, [f('big.png', 'image/png', 5 * 1024 * 1024 + 1), f('ok.png', 'image/png', 5 * 1024 * 1024)]);
check('T-UI-UP-05', '超过 5MB 拒绝、恰好 5MB 接受', r.accepted.length === 1 && r.errors[0].includes('5MB'));

const doc = buildSrcDoc([
  { path: 'index.html', content: '<link rel="stylesheet" href="style.css"><img src="uploads/a.png"><script src="./main.js"></script>' },
  { path: 'style.css', content: 'body{color:red}' },
  { path: 'main.js', content: 'console.log("</script>")' },
  { path: 'uploads/a.png', content: 'data:image/png;base64,AAA' },
]);
check('T-PV-01', '预览内联 CSS/JS 并替换上传图片', doc.includes('body{color:red}') && doc.includes('data:image/png;base64,AAA') && doc.includes('<\\/script'));
check('T-PV-02', '缺少 index.html 时预览为空', buildSrcDoc([{ path: 'a.css', content: '' }]) === '');

const step = (res: Partial<StepResponse>) => async (): Promise<StepResponse> => ({
  assistant: { role: 'assistant', content: '' }, tool_results: [], finished: false, summary: '', ...res,
});
const tool = (name: string, args = '{}') => ({ id: Math.random().toString(), name, args, ok: true, output: 'ok' });
const opts = (s: () => Promise<StepResponse>) => ({ onStep: () => {}, isCancelled: () => false, step: s });

(async () => {
  let n = 0;
  let out = await runAgentLoop(1, [], opts(async () => (++n < 3 ? step({ tool_results: [tool('read_file', String(n))] })() : step({ tool_results: [tool('finish')], finished: true, summary: '完成' })())));
  check('T-AG-01', '调用 finish 后正常结束', out.status === 'done' && n === 3);
  n = 0;
  out = await runAgentLoop(1, [], opts(async () => step({ tool_results: [tool('write_file', String(++n))] })()));
  check('T-AG-02', `超过最大步数 ${MAX_STEPS} 后停止`, out.status === 'error' && n === MAX_STEPS && out.message.includes('最大步数'));
  out = await runAgentLoop(1, [], opts(step({ tool_results: [tool('read_file', '{"path":"x"}')] })));
  check('T-AG-03', '连续 3 次相同工具调用判定死循环', out.status === 'error' && out.message.includes('相同'));
  out = await runAgentLoop(1, [], opts(step({ assistant: { role: 'assistant', content: '你好，我可以帮你生成网页。' } })));
  check('T-AG-04', '不调用工具的纯对话直接结束，不强制走工具流程', out.status === 'reply' && out.text.includes('你好'));
  n = 0;
  out = await runAgentLoop(
    1,
    [],
    opts(async () => (++n === 1 ? step({ tool_results: [tool('list_files')] })() : step({})())),
  );
  check('T-AG-05', '已经动手后连续 3 次不调用工具时停止', out.status === 'error' && out.message.includes('没有调用工具'));
  out = await runAgentLoop(1, [], opts(async () => { throw new Error('AI 余额不足'); }));
  check('T-AG-06', '模型调用失败时给出错误', out.status === 'error' && out.message.includes('余额不足'));
  out = await runAgentLoop(1, [], { onStep: () => {}, isCancelled: () => true, step: step({}) });
  check('T-AG-07', '离开页面（取消）后停止循环', out.status === 'cancelled');
  let calls = 0;
  const networkError = () => Object.assign(new Error('Network Error'), { code: 'ERR_NETWORK' });
  out = await runAgentLoop(
    1,
    [],
    opts(async () => {
      calls += 1;
      if (calls === 1) throw networkError();
      return step({ assistant: { role: 'assistant', content: '恢复啦' } })();
    }),
  );
  check('T-AG-09', '连接类错误自动重试一次后继续', out.status === 'reply' && calls === 2);
  out = await runAgentLoop(1, [], opts(async () => { throw networkError(); }));
  check('T-AG-10', '后端连不上时给出可读提示', out.status === 'error' && out.message.includes('连接后端失败'));
  const h: LlmMessage[] = [{ role: 'user', content: 'a' }, { role: 'assistant', content: 'b' }];
  prepareContinue(h);
  check('T-AG-08', '出错后重试时补一条 user 续写消息', h.length === 3 && h[2].role === 'user');
  const pass = results.filter((x) => x[2]).length;
  console.log(`\n总计 ${results.length}，通过 ${pass}，失败 ${results.length - pass}`);
})();
