"""
Minimal AI site-builder agent API.

Endpoints:
- POST /api/v1/agent/projects: create an isolated project seeded with a base template.
- POST /api/v1/agent/upload:   store one validated image (PNG/JPEG/WebP/GIF, <= 5MB) in the project.
- POST /api/v1/agent/files:    list the project's files (used by the iframe preview).
- POST /api/v1/agent/step:     run ONE agent step: call the model with tools, execute the tool calls.

The agent loop (max steps, loop detection) is orchestrated by the frontend, one step per request,
so every tool call can be shown to the user as soon as it completes.
"""

import asyncio
import base64
import binascii
import json
import logging
import re
import time
import uuid
from typing import Any, Dict, List, Optional, Tuple

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, Field
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from core.database import get_db
from models.project_files import ProjectFiles
from models.projects import Projects
from services.aihub import AIHubService

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/api/v1/agent", tags=["agent"])

MODEL = "gpt-6-luna"
MAX_IMAGES_PER_MESSAGE = 3
MAX_IMAGE_BYTES = 5 * 1024 * 1024
MAX_FILE_CHARS = 200_000
MAX_TOOL_OUTPUT_CHARS = 4000
MAX_HISTORY_MESSAGES = 60
KEEP_RECENT_MESSAGES = 40
MODEL_TIMEOUT_SECONDS = 120
MODEL_TOTAL_BUDGET_SECONDS = 240
MODEL_RETRIES = 2
UPLOAD_DIR = "uploads/"

PATH_PATTERN = re.compile(r"^[A-Za-z0-9_\-][A-Za-z0-9_\-./]{0,119}$")
DATA_URI_PATTERN = re.compile(r"^data:(image/[a-z+.-]+);base64,(.+)$", re.DOTALL)
# 纯寒暄：这类消息不提供工具，让模型直接像普通聊天一样回复，避免无意义的读文件/写文件。
SMALL_TALK_PATTERN = re.compile(
    r"^\s*(?:你好|您好|哈喽|嗨|在吗|在不在|早上好|中午好|下午好|晚上好|谢谢|多谢|感谢|辛苦了|好的|好|ok|okay|"
    r"hi|hello|hey|你是谁|你叫什么|你能做什么|你会做什么|你可以做什么|你好呀|hi~)[\s!！。.~～?？,，、]*$",
    re.IGNORECASE,
)
# 明确的建站动作：出现这些词才认为用户要改动页面。
BUILD_HINT_PATTERN = re.compile(
    r"做|改|换|加|删|移除|去掉|调整|优化|修复|重写|重做|美化|生成|创建|新建|搭建|设计|实现|增加|替换|放到|放进|插入|"
    r"页面|首页|网站|站点|样式|布局|按钮|卡片|导航|字体|配色|主题|背景|动画|交互|响应式|预览|部署|轮播|logo|图标|"
    r"html|css|js|javascript|style|layout",
    re.IGNORECASE,
)
# 识图/提问：用户只是想让模型看看图片、解释或回答问题（这类消息不挂工具）。
VISUAL_QUESTION_PATTERN = re.compile(
    r"什么|啥|是谁|哪个|哪里|识别|看看|看一下|描述|解释|为什么|怎么|多少|认识|包含|内容|意思|作用|区别",
)

TEMPLATE_FILES: Dict[str, str] = {
    "index.html": (
        "<!DOCTYPE html>\n<html lang=\"zh-CN\">\n<head>\n  <meta charset=\"UTF-8\" />\n"
        "  <meta name=\"viewport\" content=\"width=device-width, initial-scale=1.0\" />\n"
        "  <title>新项目</title>\n  <link rel=\"stylesheet\" href=\"style.css\" />\n</head>\n<body>\n"
        "  <main id=\"app\">\n    <h1>Hello, AI Site Builder</h1>\n    <p>描述你的需求，AI 会改写这个页面。</p>\n"
        "  </main>\n  <script src=\"main.js\"></script>\n</body>\n</html>\n"
    ),
    "style.css": (
        "* { box-sizing: border-box; }\nbody { margin: 0; font-family: system-ui, sans-serif; "
        "background: #f7f7fb; color: #1f2330; }\n#app { max-width: 720px; margin: 64px auto; padding: 0 24px; }\n"
    ),
    "main.js": "// 页面脚本入口\nconsole.log('ready');\n",
}

SYSTEM_PROMPT = """你是一个网页生成 Agent，在一个隔离的项目中工作。项目是纯静态网页：
- 入口文件是 index.html，样式写在 style.css，脚本写在 main.js（也可以新建其他 .css/.js 文件并在 index.html 中用相对路径引用）。
- 页面在浏览器 iframe 中直接渲染，没有构建步骤，也不能安装 npm 包；需要第三方库时可用 CDN 的 <script src="https://...">。
- 用户上传的图片保存在 uploads/ 目录下，页面中直接用相对路径引用，例如 <img src="uploads/abc.png">。

先判断用户这一句话的意图，再决定要不要动手：

A. 纯对话（打招呼、闲聊、道谢、提问、让你解释或给建议、讨论方案、让你看图回答）：
- 直接用自然语言回答，就像普通的聊天助手一样。
- 用户只发图片并问「这是什么 / 图里有什么 / 帮我看看这张图」时，直接看图回答，同样不要调用任何工具、不要读项目文件。
- 不要调用任何工具，不要 list_files、不要 read_file，也不要为了“表示礼貌”去读取或重写文件。
- 回答保持简短、自然、友好。

B. 确实需要创建或修改页面（用户明确要求做页面、改样式、加功能、修 bug 等）：
1. 直接开始调用工具，不要只回复一句“好的，我来做”。
2. 先用 list_files 了解项目文件；只有在确实需要看现有代码内容时才 read_file，不要无差别把所有文件读一遍。
3. 用 write_file 写入完整的文件内容（整体覆盖）。只写真正需要改动的文件，不要重复写入没有变化的文件。
4. 每次修改都要保证页面能直接运行，界面美观、可交互。
5. 全部完成后必须调用 finish，并用中文简要总结做了什么。

回复用户时使用中文，保持简短。"""

TOOLS: List[Dict[str, Any]] = [
    {
        "type": "function",
        "function": {
            "name": "list_files",
            "description": "列出项目中的所有文件及大小（代替终端命令 ls）",
            "parameters": {"type": "object", "properties": {}, "required": []},
        },
    },
    {
        "type": "function",
        "function": {
            "name": "read_file",
            "description": "读取项目内的文本文件",
            "parameters": {
                "type": "object",
                "properties": {"path": {"type": "string", "description": "相对项目根目录的路径，如 index.html"}},
                "required": ["path"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "write_file",
            "description": "创建或整体覆盖项目内的文本文件",
            "parameters": {
                "type": "object",
                "properties": {
                    "path": {"type": "string", "description": "相对项目根目录的路径"},
                    "content": {"type": "string", "description": "完整文件内容"},
                },
                "required": ["path", "content"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "finish",
            "description": "任务完成时调用，结束循环并刷新预览",
            "parameters": {
                "type": "object",
                "properties": {"summary": {"type": "string", "description": "完成内容的简要总结"}},
                "required": ["summary"],
            },
        },
    },
]


# ==================== Schemas ====================


class CreateProjectRequest(BaseModel):
    title: str = Field(default="新项目", max_length=200)


class CreateProjectResponse(BaseModel):
    id: int


class UploadRequest(BaseModel):
    project_id: int
    name: str = Field(default="image", max_length=200)
    data_uri: str


class UploadResponse(BaseModel):
    path: str


class FilesRequest(BaseModel):
    project_id: int


class FileItem(BaseModel):
    path: str
    content: str


class FilesResponse(BaseModel):
    files: List[FileItem]


class AgentMessage(BaseModel):
    role: str
    content: Optional[str] = None
    images: Optional[List[str]] = None
    tool_calls: Optional[List[Dict[str, Any]]] = None
    tool_call_id: Optional[str] = None


class StepRequest(BaseModel):
    project_id: int
    messages: List[AgentMessage]


class ToolResult(BaseModel):
    id: str
    name: str
    args: str
    ok: bool
    output: str


class StepResponse(BaseModel):
    assistant: AgentMessage
    tool_results: List[ToolResult]
    finished: bool
    summary: str


# ==================== Pure helpers ====================


def normalize_path(raw: Any) -> str:
    """Validate a project-relative path; reject absolute paths, traversal and odd characters."""
    path = str(raw or "").strip().replace("\\", "/")
    while path.startswith("./"):
        path = path[2:]
    segments = path.split("/")
    if not path or path.startswith("/") or not PATH_PATTERN.match(path) or any(s in ("", ".", "..") for s in segments):
        raise ValueError(f"非法路径：{raw!r}，只能使用项目内的相对路径")
    return path


def detect_image_type(data: bytes) -> Optional[Tuple[str, str]]:
    """Detect the real image type from magic bytes. Returns (mime, extension)."""
    if data.startswith(b"\x89PNG\r\n\x1a\n"):
        return "image/png", "png"
    if data.startswith(b"\xff\xd8\xff"):
        return "image/jpeg", "jpg"
    if data[:6] in (b"GIF87a", b"GIF89a"):
        return "image/gif", "gif"
    if len(data) >= 12 and data[:4] == b"RIFF" and data[8:12] == b"WEBP":
        return "image/webp", "webp"
    return None


def parse_image_data_uri(data_uri: str) -> Tuple[str, str, bytes]:
    """Validate an uploaded image data URI. Returns (mime, extension, raw bytes)."""
    match = DATA_URI_PATTERN.match(data_uri or "")
    if not match:
        raise ValueError("文件格式不支持，仅支持 PNG / JPG / WebP / GIF 图片")
    try:
        raw = base64.b64decode(match.group(2), validate=True)
    except (binascii.Error, ValueError) as exc:
        raise ValueError("图片数据损坏，无法解析") from exc
    if len(raw) > MAX_IMAGE_BYTES:
        raise ValueError("单张图片不能超过 5MB")
    detected = detect_image_type(raw)
    if not detected:
        raise ValueError("文件格式不支持，仅支持 PNG / JPG / WebP / GIF 图片")
    return detected[0], detected[1], raw


def truncate(text: str, limit: int = MAX_TOOL_OUTPUT_CHARS) -> str:
    if len(text) <= limit:
        return text
    return text[:limit] + f"\n...（已截断，原长度 {len(text)} 字符）"


def describe_model_error(exc: Optional[Exception]) -> str:
    """Turn a provider/network exception into a readable Chinese hint."""
    if exc is None:
        return "模型没有返回结果"
    text = str(exc) or exc.__class__.__name__
    lowered = text.lower()
    if isinstance(exc, (asyncio.TimeoutError, TimeoutError)):
        return f"模型响应超时（超过 {MODEL_TIMEOUT_SECONDS} 秒），请稍后重试"
    if any(k in lowered for k in ("connect", "getaddrinfo", "network error", "nodename nor servname", "ssl")):
        return f"无法连接模型服务，请检查网络和 APP_AI_BASE_URL 配置（{text[:160]}）"
    if "429" in text or "rate limit" in lowered:
        return "模型服务限流，请稍后重试"
    if "401" in text or "403" in text or "invalid api key" in lowered:
        return "模型鉴权失败，请检查 APP_AI_KEY"
    return text[:300]


def is_small_talk(text: str) -> bool:
    """Greetings / thanks / small talk with no work implied."""
    return bool(SMALL_TALK_PATTERN.match((text or "").strip()))


def needs_tools(messages: List["AgentMessage"]) -> bool:
    """Decide whether this turn may use the project tools.

    Only a clear "please build / change the page" request gets tools. Pure chat and
    "what is in this image?" questions are answered directly, so a greeting or an
    image question never triggers list_files / read_file.
    """
    for msg in reversed(messages):
        if msg.role != "user":
            continue
        text = (msg.content or "").strip()
        if is_small_talk(text):
            return False
        if msg.images:
            # 带图：明确要求改页面才挂工具；“这是什么/帮我看看”这类识图提问直接回答。
            if BUILD_HINT_PATTERN.search(text):
                return True
            if VISUAL_QUESTION_PATTERN.search(text):
                return False
            # 只有图片、没有文字：当成素材，允许动手
            return not text
        return True
    return False


def trim_history(messages: List[AgentMessage]) -> List[AgentMessage]:
    """Keep the first user request plus the most recent messages, starting at a user message."""
    if len(messages) <= MAX_HISTORY_MESSAGES:
        return messages
    tail = messages[-KEEP_RECENT_MESSAGES:]
    while tail and tail[0].role != "user":
        tail = tail[1:]
    return [messages[0], *tail]


def validate_messages(messages: List[AgentMessage]) -> None:
    if not messages:
        raise ValueError("消息不能为空")
    for msg in messages:
        if msg.role not in ("user", "assistant", "tool"):
            raise ValueError(f"不支持的消息角色：{msg.role}")
        if msg.images and len(msg.images) > MAX_IMAGES_PER_MESSAGE:
            raise ValueError("每条消息最多 3 张图片")


def build_model_messages(messages: List[AgentMessage], image_data: Dict[str, str]) -> List[Dict[str, Any]]:
    """Convert stored history to OpenAI-compatible messages.

    Only the latest user message that carries images gets the real image content; older images
    become text placeholders so the context does not keep growing.
    """
    latest_image_index = max((i for i, m in enumerate(messages) if m.role == "user" and m.images), default=-1)
    result: List[Dict[str, Any]] = [{"role": "system", "content": SYSTEM_PROMPT}]
    for index, msg in enumerate(messages):
        if msg.role == "user":
            text = msg.content or ""
            images = msg.images or []
            if images:
                text += "\n\n附带图片已保存为：" + "、".join(images) + "（页面中可直接用这些相对路径引用）"
            if index == latest_image_index:
                parts: List[Dict[str, Any]] = [{"type": "text", "text": text}]
                for path in images:
                    if path in image_data:
                        parts.append({"type": "image_url", "image_url": {"url": image_data[path]}})
                result.append({"role": "user", "content": parts})
            else:
                if images:
                    text += "\n[历史图片内容已省略]"
                result.append({"role": "user", "content": text})
        elif msg.role == "assistant":
            entry: Dict[str, Any] = {"role": "assistant", "content": msg.content or None}
            if msg.tool_calls:
                entry["tool_calls"] = msg.tool_calls
            elif not msg.content:
                entry["content"] = "（无回复）"
            result.append(entry)
        else:
            result.append({"role": "tool", "tool_call_id": msg.tool_call_id or "", "content": truncate(msg.content or "")})
    return result


# ==================== DB helpers ====================


async def ensure_project(db: AsyncSession, project_id: int) -> None:
    project = await db.get(Projects, project_id)
    if project is None:
        raise HTTPException(status_code=404, detail="项目不存在")


async def get_file(db: AsyncSession, project_id: int, path: str) -> Optional[ProjectFiles]:
    result = await db.execute(
        select(ProjectFiles).where(ProjectFiles.project_id == project_id, ProjectFiles.path == path)
    )
    return result.scalars().first()


async def run_tool(db: AsyncSession, project_id: int, name: str, args: Dict[str, Any]) -> Tuple[bool, str]:
    """Execute one tool inside the project's isolated file space."""
    if name == "list_files":
        rows = (await db.execute(select(ProjectFiles).where(ProjectFiles.project_id == project_id))).scalars().all()
        listing = [f"{r.path}  ({len(r.content)} 字符{'，图片' if r.path.startswith(UPLOAD_DIR) else ''})" for r in rows]
        return True, "\n".join(sorted(listing)) or "（项目为空）"
    if name == "read_file":
        path = normalize_path(args.get("path"))
        row = await get_file(db, project_id, path)
        if row is None:
            return False, f"文件不存在：{path}"
        if path.startswith(UPLOAD_DIR):
            return True, f"图片文件（二进制），页面中可用相对路径 {path} 引用"
        return True, truncate(row.content, 8000)
    if name == "write_file":
        path = normalize_path(args.get("path"))
        if path.startswith(UPLOAD_DIR):
            return False, "uploads/ 目录只存放用户上传的图片，不能写入"
        content = args.get("content")
        if not isinstance(content, str):
            return False, "content 必须是字符串"
        if len(content) > MAX_FILE_CHARS:
            return False, f"文件过大（超过 {MAX_FILE_CHARS} 字符）"
        row = await get_file(db, project_id, path)
        if row is None:
            db.add(ProjectFiles(project_id=project_id, path=path, content=content))
        else:
            row.content = content
        await db.commit()
        return True, f"已写入 {path}（{len(content)} 字符）"
    if name == "finish":
        if await get_file(db, project_id, "index.html") is None:
            return False, "缺少 index.html，无法完成"
        return True, str(args.get("summary") or "已完成")
    return False, f"未知工具：{name}"


# ==================== Routes ====================


@router.post("/projects", response_model=CreateProjectResponse)
async def create_project(data: CreateProjectRequest, db: AsyncSession = Depends(get_db)):
    project = Projects(title=(data.title or "新项目").strip()[:200] or "新项目")
    db.add(project)
    await db.flush()
    for path, content in TEMPLATE_FILES.items():
        db.add(ProjectFiles(project_id=project.id, path=path, content=content))
    await db.commit()
    return CreateProjectResponse(id=project.id)


@router.post("/upload", response_model=UploadResponse)
async def upload_image(data: UploadRequest, db: AsyncSession = Depends(get_db)):
    try:
        mime, ext, raw = parse_image_data_uri(data.data_uri)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    await ensure_project(db, data.project_id)
    path = f"{UPLOAD_DIR}{uuid.uuid4().hex[:12]}.{ext}"
    stored = f"data:{mime};base64,{base64.b64encode(raw).decode()}"
    db.add(ProjectFiles(project_id=data.project_id, path=path, content=stored))
    await db.commit()
    return UploadResponse(path=path)


@router.post("/files", response_model=FilesResponse)
async def list_project_files(data: FilesRequest, db: AsyncSession = Depends(get_db)):
    await ensure_project(db, data.project_id)
    rows = (await db.execute(select(ProjectFiles).where(ProjectFiles.project_id == data.project_id))).scalars().all()
    return FilesResponse(files=[FileItem(path=r.path, content=r.content) for r in rows])


@router.post("/step", response_model=StepResponse)
async def agent_step(data: StepRequest, db: AsyncSession = Depends(get_db)):
    try:
        validate_messages(data.messages)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    await ensure_project(db, data.project_id)

    history = trim_history(data.messages)
    wanted = {p for m in history if m.role == "user" and m.images for p in m.images}
    image_data: Dict[str, str] = {}
    if wanted:
        rows = (
            await db.execute(
                select(ProjectFiles).where(ProjectFiles.project_id == data.project_id, ProjectFiles.path.in_(wanted))
            )
        ).scalars().all()
        image_data = {r.path: r.content for r in rows}
    await db.commit()  # close the read phase before the slow model call

    model_messages = build_model_messages(history, image_data)
    # 纯寒暄、识图提问都不挂工具：模型只能直接回话，前端也据此按普通对话渲染。
    tool_enabled = needs_tools(history)
    request_kwargs: Dict[str, Any] = {
        "model": MODEL,
        "messages": model_messages,
        "max_tokens": 16000,
        "temperature": 0.3,
    }
    if tool_enabled:
        request_kwargs.update(tools=TOOLS, tool_choice="auto")
    try:
        client = AIHubService()._require_ai_client()
    except ValueError as exc:
        raise HTTPException(status_code=500, detail=str(exc)) from exc

    response = None
    last_error: Optional[Exception] = None
    deadline = time.monotonic() + MODEL_TOTAL_BUDGET_SECONDS
    for attempt in range(MODEL_RETRIES + 1):
        remaining = deadline - time.monotonic()
        if remaining <= 1:
            break
        try:
            response = await asyncio.wait_for(
                client.chat.completions.create(**request_kwargs),
                timeout=min(MODEL_TIMEOUT_SECONDS, remaining),
            )
            break
        except Exception as exc:  # network / provider errors: retry with backoff
            last_error = exc
            logger.warning("agent step model call failed (attempt %s): %s", attempt + 1, exc)
            if "insufficient_ai_balance" in str(exc):
                raise HTTPException(
                    status_code=402,
                    detail="AI 余额不足，模型无法调用。请到 Atoms Cloud 充值 AI 余额后点击“重试”。",
                ) from exc
            if attempt < MODEL_RETRIES:
                await asyncio.sleep(1.5 * (attempt + 1))
    if response is None:
        raise HTTPException(status_code=502, detail=f"模型调用失败：{describe_model_error(last_error)}")

    message = response.choices[0].message
    tool_calls = [
        {"id": c.id, "type": "function", "function": {"name": c.function.name, "arguments": c.function.arguments or "{}"}}
        for c in (message.tool_calls or [])
    ]

    results: List[ToolResult] = []
    finished = False
    summary = ""
    for call in tool_calls:
        name = call["function"]["name"]
        raw_args = call["function"]["arguments"]
        try:
            args = json.loads(raw_args) if raw_args.strip() else {}
            if not isinstance(args, dict):
                raise ValueError("参数必须是 JSON 对象")
            ok, output = await run_tool(db, data.project_id, name, args)
        except (ValueError, json.JSONDecodeError) as exc:
            await db.rollback()
            ok, output = False, f"工具执行失败：{exc}"
        except Exception as exc:
            await db.rollback()
            logger.exception("tool %s failed", name)
            ok, output = False, f"工具执行出错：{exc}"
        results.append(ToolResult(id=call["id"], name=name, args=raw_args, ok=ok, output=truncate(output)))
        if name == "finish" and ok:
            finished = True
            summary = output

    assistant = AgentMessage(role="assistant", content=message.content or "", tool_calls=tool_calls or None)
    return StepResponse(assistant=assistant, tool_results=results, finished=finished, summary=summary)
