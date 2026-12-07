"""接口与 Agent 端到端测试脚本（在 app/backend 下运行：python tests_agent_e2e.py）。"""

import base64
import json
import sys
import time
import urllib.request

sys.path.insert(0, ".")
from routers.agent import (  # noqa: E402
    AgentMessage,
    build_model_messages,
    normalize_path,
    parse_image_data_uri,
    trim_history,
)

BASE = "http://localhost:8000/api/v1/agent"
RESULTS = []

PNG = base64.b64decode(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=="
)
GIF = b"GIF89a" + b"\x01\x00\x01\x00\x00\x00\x00;"
WEBP = b"RIFF\x1a\x00\x00\x00WEBPVP8 " + b"\x00" * 14
JPG = b"\xff\xd8\xff\xe0" + b"\x00" * 20


def uri(mime, data):
    return f"data:{mime};base64,{base64.b64encode(data).decode()}"


def post(path, body, timeout=60):
    req = urllib.request.Request(BASE + path, json.dumps(body).encode(), {"Content-Type": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            return r.status, json.loads(r.read())
    except urllib.error.HTTPError as e:
        return e.code, json.loads(e.read() or b"{}")


def check(case_id, name, cond, detail=""):
    RESULTS.append((case_id, name, bool(cond), detail))
    print(f"[{'PASS' if cond else 'FAIL'}] {case_id} {name} {detail}")


def expect_error(fn):
    try:
        fn()
        return False
    except ValueError:
        return True


# ---------- 单元：沙箱与上下文 ----------
check("T-SB-01", "路径越界 ../ 被拒绝", expect_error(lambda: normalize_path("../etc/passwd")))
check("T-SB-02", "绝对路径被拒绝", expect_error(lambda: normalize_path("/etc/passwd")))
check("T-SB-03", "正常相对路径通过", normalize_path("./css/a.css") == "css/a.css")
check("T-UP-07", "伪造扩展名（文本冒充 png）被拒绝", expect_error(lambda: parse_image_data_uri(uri("image/png", b"hello world"))))
hist = [AgentMessage(role="user", content="a", images=["uploads/1.png"]), AgentMessage(role="assistant", content="ok"),
        AgentMessage(role="user", content="b", images=["uploads/2.png"])]
mm = build_model_messages(hist, {"uploads/1.png": "data:x", "uploads/2.png": "data:y"})
check("T-CTX-01", "仅最近一条带图消息携带原图，历史图片换成占位",
      isinstance(mm[3]["content"], list) and isinstance(mm[1]["content"], str) and "已省略" in mm[1]["content"])
long_hist = [AgentMessage(role="user", content="first")] + [
    AgentMessage(role="user" if i % 2 else "assistant", content=str(i)) for i in range(80)]
trimmed = trim_history(long_hist)
check("T-CTX-02", "超长上下文裁剪保留首条需求", trimmed[0].content == "first" and len(trimmed) <= 41)

# ---------- 接口：项目 / 上传 / 隔离 ----------
s, p1 = post("/projects", {"title": "测试A"})
s2, p2 = post("/projects", {"title": "测试B"})
check("T-PJ-01", "创建项目", s == 200 and "id" in p1)
s, f = post("/files", {"project_id": p1["id"]})
paths = sorted(x["path"] for x in f.get("files", []))
check("T-PJ-02", "新项目包含基础模板", paths == ["index.html", "main.js", "style.css"], str(paths))
for cid, mime, data in [("T-UP-01", "image/png", PNG), ("T-UP-02", "image/jpeg", JPG),
                        ("T-UP-03", "image/webp", WEBP), ("T-UP-04", "image/gif", GIF)]:
    s, r = post("/upload", {"project_id": p1["id"], "name": "x", "data_uri": uri(mime, data)})
    check(cid, f"上传 {mime}", s == 200 and r.get("path", "").startswith("uploads/"), str(r))
s, r = post("/upload", {"project_id": p1["id"], "name": "a.pdf", "data_uri": uri("application/pdf", b"%PDF-1.4")})
check("T-UP-05", "上传 PDF 被拒绝(400)", s == 400 and "格式" in r.get("detail", ""), str(r))
big = PNG + b"\x00" * (5 * 1024 * 1024 + 10)
s, r = post("/upload", {"project_id": p1["id"], "name": "big.png", "data_uri": uri("image/png", big)}, 120)
check("T-UP-06", "上传超过 5MB 被拒绝(400)", s == 400 and "5MB" in r.get("detail", ""), str(r))
s, r = post("/upload", {"project_id": 99999999, "name": "x", "data_uri": uri("image/png", PNG)})
check("T-UP-08", "上传到不存在的项目返回 404", s == 404, str(r))
s, r = post("/step", {"project_id": p1["id"], "messages": [
    {"role": "user", "content": "x", "images": ["uploads/a.png"] * 4}]})
check("T-UP-09", "单条消息 4 张图片被后端拒绝(400)", s == 400 and "3" in r.get("detail", ""), str(r))
s, f2 = post("/files", {"project_id": p2["id"]})
check("T-SB-04", "项目文件相互隔离", not any(x["path"].startswith("uploads/") for x in f2["files"]))

# ---------- 端到端：真实模型 Agent 循环 ----------
def loop(pid, history, max_steps=25):
    tools = []
    for _ in range(max_steps):
        s, r = post("/step", {"project_id": pid, "messages": history}, 600)
        if s != 200:
            return False, tools, f"HTTP {s}: {r}"
        history.append(r["assistant"])
        for t in r["tool_results"]:
            tools.append((t["name"], t["ok"], t["output"][:80]))
            history.append({"role": "tool", "tool_call_id": t["id"], "content": json.dumps({"ok": t["ok"], "output": t["output"]})})
        if r["finished"]:
            return True, tools, r["summary"]
        if not r["tool_results"]:
            history.append({"role": "user", "content": "如果已完成请调用 finish，否则继续使用工具。"})
    return False, tools, "超过最大步数"


t0 = time.time()
hist = [{"role": "user", "content": "做一个待办清单网页：可以添加、勾选完成和删除任务"}]
ok, tools, summary = loop(p2["id"], hist)
s, f = post("/files", {"project_id": p2["id"]})
html = next((x["content"] for x in f["files"] if x["path"] == "index.html"), "")
check("T-E2E-01", "文字需求生成待办清单并调用 finish",
      ok and any(n == "write_file" and o for n, o, _ in tools) and html != "", f"{len(tools)} 次工具调用, {time.time()-t0:.0f}s, {summary[:60]}")
print("工具序列:", [t[0] for t in tools])

hist.append({"role": "user", "content": "改成深色主题"})
ok2, tools2, summary2 = loop(p2["id"], hist)
s, f = post("/files", {"project_id": p2["id"]})
check("T-E2E-02", "同一会话多轮修改（深色主题）", ok2 and any(n == "write_file" for n, _, _ in tools2), summary2[:60])

s, up = post("/upload", {"project_id": p2["id"], "name": "logo.png", "data_uri": uri("image/png", PNG)})
hist.append({"role": "user", "content": "把这张图作为页面顶部的 logo 显示", "images": [up["path"]]})
ok3, tools3, summary3 = loop(p2["id"], hist)
s, f = post("/files", {"project_id": p2["id"]})
blob = "".join(x["content"] for x in f["files"] if not x["path"].startswith("uploads/"))
check("T-E2E-03", "带图消息：页面引用上传图片", ok3 and up["path"] in blob, summary3[:60])

passed = sum(1 for r in RESULTS if r[2])
print(f"\n总计 {len(RESULTS)}，通过 {passed}，失败 {len(RESULTS) - passed}")
json.dump(RESULTS, open("/tmp/api_results.json", "w"), ensure_ascii=False)
