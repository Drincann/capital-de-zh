import http from "node:http";
import {
  randomBytes,
  randomUUID,
  scryptSync,
  timingSafeEqual,
} from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { spawn } from "node:child_process";
import os from "node:os";
import path from "node:path";
import {
  createProgressState,
  DEFAULT_PROJECT_ROOT,
} from "./progress-state.mjs";
import { setAdoptedVersion } from "./adoption-state.mjs";
import {
  addUserFeedback,
  resolveUserFeedback,
} from "./feedback-state.mjs";
import { setAdoptedAudioVersion } from "./audio-adoption-state.mjs";
import { handleAudioRequest } from "./audio-files.mjs";
import {
  applyAudioQueueState,
  createAudioGenerationQueue,
  directNetworkEnvironment,
} from "./audio-generation-queue.mjs";
import {
  applyAudioPublishQueueState,
  createAudioPublishQueue,
  loadAudioPublishConfig,
} from "./audio-publish.mjs";

const root = process.cwd();
const port = Number(process.env.PORT || 4173);
const bindHost = String(process.env.HOST || "127.0.0.1").trim();
const isLoopbackBind = /^(?:127\.0\.0\.1|localhost|::1)$/i.test(bindHost);
const workbenchCsrfToken = randomUUID();
const LOCAL_HOST_PATTERN = /^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d{1,5})?$/i;

function discoverLanAddresses() {
  const ips = [];
  const interfaces = os.networkInterfaces();
  for (const entries of Object.values(interfaces)) {
    for (const entry of entries || []) {
      if (entry && entry.family === "IPv4" && !entry.internal && entry.address) {
        ips.push(entry.address);
      }
    }
  }
  return [...new Set(ips)];
}

function buildAllowedHosts() {
  const hosts = new Set([
    `127.0.0.1:${port}`,
    `localhost:${port}`,
    `[::1]:${port}`,
  ]);
  if (!isLoopbackBind) {
    if (bindHost !== "0.0.0.0" && bindHost !== "::") {
      hosts.add(`${bindHost.toLowerCase()}:${port}`);
    }
    for (const ip of discoverLanAddresses()) {
      hosts.add(`${ip.toLowerCase()}:${port}`);
    }
    const extra = String(process.env.ALLOWED_HOSTS || "")
      .split(",")
      .map((item) => item.trim().toLowerCase())
      .filter(Boolean);
    for (const item of extra) {
      hosts.add(item.includes(":") ? item : `${item}:${port}`);
    }
  }
  return hosts;
}

let cachedHostPolicy = { expiresAt: 0, hosts: new Set(), origins: new Set() };

function currentHostPolicy() {
  const now = Date.now();
  if (now < cachedHostPolicy.expiresAt) {
    return cachedHostPolicy;
  }
  const hosts = buildAllowedHosts();
  const origins = new Set([...hosts].map((h) => `http://${h}`));
  cachedHostPolicy = { expiresAt: now + 2_000, hosts, origins };
  return cachedHostPolicy;
}

function generateReadablePasscode(length = 12) {
  const alphabet = "23456789abcdefghjkmnpqrstuvwxyz";
  const maxValid = 256 - (256 % alphabet.length);
  let out = "";
  while (out.length < length) {
    const buf = randomBytes(length * 2);
    for (const byte of buf) {
      if (byte < maxValid) {
        out += alphabet[byte % alphabet.length];
        if (out.length === length) break;
      }
    }
  }
  return out;
}

async function initPasscodeVerifier() {
  if (isLoopbackBind) return null;
  const configuredHash = String(process.env.WORKBENCH_PASSCODE_HASH || "").trim();
  if (configuredHash.includes(":")) {
    const [saltHex, hashHex] = configuredHash.split(":", 2);
    const salt = Buffer.from(saltHex, "hex");
    const hash = Buffer.from(hashHex, "hex");
    if (salt.length >= 16 && hash.length === 32) {
      return { salt, hash };
    }
  }
  const passcode = generateReadablePasscode(12);
  const salt = randomBytes(16);
  const hash = scryptSync(passcode, salt, 32);
  const passcodeFile = String(process.env.WORKBENCH_PASSCODE_FILE || "").trim();
  if (passcodeFile) {
    await writeFile(passcodeFile, `${passcode}\n`, {
      encoding: "utf8",
      mode: 0o600,
    });
  }
  return { salt, hash };
}

const passcodeVerifier = await initPasscodeVerifier();
const SESSION_TTL_MS = 12 * 60 * 60 * 1000;
const MAX_SESSIONS = 64;
const sessions = new Map();
const loginAttempts = new Map();

function verifyPasscode(candidate) {
  if (!passcodeVerifier || typeof candidate !== "string") return false;
  const trimmed = candidate.trim();
  if (trimmed.length < 8 || trimmed.length > 128) return false;
  const derived = scryptSync(
    trimmed,
    passcodeVerifier.salt,
    passcodeVerifier.hash.length
  );
  return timingSafeEqual(derived, passcodeVerifier.hash);
}

function checkLoginRateLimit(peerIp) {
  const now = Date.now();
  for (const [ip, record] of loginAttempts) {
    if (now >= record.resetAt) loginAttempts.delete(ip);
  }
  const entry = loginAttempts.get(peerIp);
  if (entry && now < entry.resetAt && entry.count >= 5) {
    return false;
  }
  return true;
}

function recordFailedLogin(peerIp) {
  const now = Date.now();
  const entry = loginAttempts.get(peerIp);
  if (!entry || now >= entry.resetAt) {
    loginAttempts.set(peerIp, { count: 1, resetAt: now + 60_000 });
  } else {
    entry.count += 1;
  }
}

function createSession() {
  const now = Date.now();
  for (const [sid, session] of sessions) {
    if (now >= session.expiresAt) sessions.delete(sid);
  }
  while (sessions.size >= MAX_SESSIONS) {
    const oldestKey = sessions.keys().next().value;
    if (!oldestKey) break;
    sessions.delete(oldestKey);
  }
  const sessionId = randomBytes(32).toString("base64url");
  const csrfToken = randomBytes(32).toString("base64url");
  sessions.set(sessionId, {
    csrfToken,
    expiresAt: now + SESSION_TTL_MS,
  });
  return { sessionId, csrfToken };
}

function readAuthenticatedSession(request) {
  const rawCookie = String(request.headers.cookie || "");
  for (const part of rawCookie.split(";")) {
    const trimmed = part.trim();
    if (!trimmed.startsWith("workbench_sid=")) continue;
    const sid = trimmed.slice("workbench_sid=".length).trim();
    if (!/^[A-Za-z0-9_-]{32,128}$/.test(sid)) return null;
    const session = sessions.get(sid);
    if (!session) return null;
    if (Date.now() >= session.expiresAt) {
      sessions.delete(sid);
      return null;
    }
    return session;
  }
  return null;
}

function isLoopbackPeer(request) {
  const addr = String(request.socket?.remoteAddress || "");
  return (
    addr === "127.0.0.1" ||
    addr === "::1" ||
    addr === "::ffff:127.0.0.1"
  );
}

function renderLoginHtml() {
  return `<!doctype html>
<html lang="zh-CN">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>《资本论》译审工作台 · 访问验证</title>
    <style>
      :root {
        color-scheme: light dark;
        --bg: #f6f4ef;
        --card: #ffffff;
        --ink: #1e1d1a;
        --muted: #6c6860;
        --line: rgba(30, 29, 26, 0.14);
        --btn: #1e1d1a;
        --btn-ink: #f6f4ef;
        --err: #b42318;
      }
      @media (prefers-color-scheme: dark) {
        :root {
          --bg: #151513;
          --card: #1e1e1b;
          --ink: #ece8df;
          --muted: #9d988e;
          --line: rgba(236, 232, 223, 0.16);
          --btn: #ece8df;
          --btn-ink: #151513;
          --err: #f97066;
        }
      }
      * { box-sizing: border-box; }
      body {
        margin: 0;
        min-height: 100vh;
        display: grid;
        place-items: center;
        padding: 24px;
        background: var(--bg);
        color: var(--ink);
        font: 15px/1.5 -apple-system, BlinkMacSystemFont, "PingFang SC", "Microsoft YaHei", sans-serif;
      }
      form {
        width: 100%;
        max-width: 360px;
        padding: 28px;
        background: var(--card);
        border: 1px solid var(--line);
        border-radius: 12px;
      }
      h1 {
        margin: 0 0 6px;
        font-size: 18px;
        font-weight: 600;
      }
      p {
        margin: 0 0 18px;
        color: var(--muted);
        font-size: 13px;
      }
      input {
        width: 100%;
        padding: 10px 12px;
        border: 1px solid var(--line);
        border-radius: 8px;
        background: transparent;
        color: var(--ink);
        font: 15px/1.4 ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
        letter-spacing: 0.04em;
      }
      button {
        margin-top: 14px;
        width: 100%;
        padding: 10px 14px;
        border: 0;
        border-radius: 8px;
        background: var(--btn);
        color: var(--btn-ink);
        font-size: 14px;
        font-weight: 500;
        cursor: pointer;
      }
      #err {
        margin-top: 10px;
        min-height: 20px;
        color: var(--err);
        font-size: 13px;
      }
    </style>
  </head>
  <body>
    <form id="loginForm" autocomplete="off">
      <h1>《资本论》第一卷 · 译审工作台</h1>
      <p>请输入一次性访问口令进入工作台</p>
      <input id="passcode" type="password" placeholder="访问口令" autofocus required />
      <button type="submit" id="submitBtn">进入工作台</button>
      <div id="err" role="alert"></div>
    </form>
    <script>
      const form = document.getElementById("loginForm");
      const input = document.getElementById("passcode");
      const err = document.getElementById("err");
      const btn = document.getElementById("submitBtn");
      form.addEventListener("submit", async (event) => {
        event.preventDefault();
        err.textContent = "";
        btn.disabled = true;
        try {
          const res = await fetch("/api/login", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ passcode: input.value })
          });
          const data = await res.json().catch(() => ({}));
          if (!res.ok) {
            err.textContent = data.error || "口令无效";
            btn.disabled = false;
            return;
          }
          location.reload();
        } catch {
          err.textContent = "网络请求失败，请重试";
          btn.disabled = false;
        }
      });
    </script>
  </body>
</html>`;
}
const htmlPath = path.join(root, "public", "index.html");
const projectRoot = path.resolve(
  process.env.CAPITAL_PROJECT_ROOT || process.argv[2] || DEFAULT_PROJECT_ROOT
);
const repoRoot = path.resolve(root, "..");
const audioController = path.join(
  projectRoot,
  "audio",
  "scripts",
  "audio-controller.mjs"
);
const audioQueue = createAudioGenerationQueue({
  controller: audioController,
  cwd: root,
});
const audioGenerationPlans = new Map();
const audioPublishConfig = await loadAudioPublishConfig(root);
const audioPublishQueue = createAudioPublishQueue({
  projectRoot,
  config: audioPublishConfig,
});

async function progressState() {
  return applyAudioPublishQueueState(
    applyAudioQueueState(
      await createProgressState(projectRoot),
      audioQueue.snapshot()
    ),
    audioPublishQueue.snapshot()
  );
}

function findUnitContext(state, unitId) {
  for (const group of state.frontMatter || []) {
    const unit = (group.sections || []).find((item) => item.unit_id === unitId);
    if (unit) {
      return {
        unit,
        chapterNumberLabel: group.numberLabel || "",
        chapterTitle: group.title || "",
      };
    }
  }
  for (const part of state.parts || []) {
    for (const chapter of part.chapters || []) {
      const unit = (chapter.sections || []).find((item) => item.unit_id === unitId);
      if (unit) {
        return {
          unit,
          chapterNumberLabel: chapter.numberLabel || "",
          chapterTitle: chapter.title || "",
        };
      }
    }
  }
  return null;
}

function audioConflict(state, active) {
  const context = findUnitContext(state, active.unitId);
  const model = context?.unit.audio?.models?.find(
    (item) => item.id === active.modelId
  );
  const completedChunks = Number(model?.completedChunks || 0);
  const chunkCount = Number(model?.chunkCount || 0);
  const chapterLabel = [context?.chapterNumberLabel, context?.chapterTitle]
    .filter(Boolean)
    .join(" ");
  const sectionTitle = context?.unit.title_zh || "";
  const location = [chapterLabel, sectionTitle && `「${sectionTitle}」`]
    .filter(Boolean)
    .join(" · ") || active.unitId;
  const progress = chunkCount ? `（${completedChunks}/${chunkCount}）` : "";
  const action = active.operation === "patch" ? "修正语音" : "生成语音";
  return {
    error: `${location}正在${action}${progress}，完成后才能开始新的任务。`,
    activeTask: {
      unitId: active.unitId,
      modelId: active.modelId,
      operation: active.operation,
      chapterNumberLabel: context?.chapterNumberLabel || "",
      chapterTitle: context?.chapterTitle || "",
      sectionTitle,
      completedChunks,
      chunkCount,
      startedAt: active.startedAt || "",
    },
  };
}

async function readJsonBody(request, maxBytes = 16384) {
  let body = "";
  for await (const chunk of request) {
    body += chunk;
    if (Buffer.byteLength(body, "utf8") > maxBytes) {
      throw new Error("请求过大");
    }
  }
  return JSON.parse(body || "{}");
}

function tokensMatch(provided, expected) {
  if (typeof provided !== "string" || !provided) return false;
  const left = Buffer.from(provided, "utf8");
  const right = Buffer.from(expected, "utf8");
  return left.length === right.length && timingSafeEqual(left, right);
}

function extractRequestOrigin(request) {
  const origin = String(request.headers.origin || "").trim().toLowerCase();
  if (origin) return origin;
  const referer = String(request.headers.referer || "").trim();
  if (!referer) return "";
  try {
    return new URL(referer).origin.toLowerCase();
  } catch {
    return "";
  }
}

function validateRequest(request, pathname) {
  const { hosts: allowedHosts, origins: allowedOrigins } = currentHostPolicy();
  const host = String(request.headers.host || "").trim().toLowerCase();
  if (!host || !allowedHosts.has(host)) {
    return { ok: false, status: 421, error: "不允许通过当前主机地址访问工作台" };
  }
  const localLoopback =
    isLoopbackPeer(request) && LOCAL_HOST_PATTERN.test(host);
  const session = localLoopback
    ? { csrfToken: workbenchCsrfToken }
    : readAuthenticatedSession(request);

  if (request.method !== "GET" && request.method !== "HEAD") {
    const fetchSite = String(request.headers["sec-fetch-site"] || "").trim();
    if (fetchSite && fetchSite !== "same-origin" && fetchSite !== "none") {
      return { ok: false, status: 403, error: "拒绝跨站写操作请求" };
    }
    const reqOrigin = extractRequestOrigin(request);
    if (!localLoopback && !reqOrigin) {
      return { ok: false, status: 403, error: "缺少请求来源校验头" };
    }
    if (reqOrigin && !allowedOrigins.has(reqOrigin)) {
      return { ok: false, status: 403, error: "拒绝非受信任来源请求" };
    }
    const contentType = String(request.headers["content-type"] || "")
      .trim()
      .toLowerCase();
    if (!contentType.startsWith("application/json")) {
      return { ok: false, status: 415, error: "请求内容须为 application/json" };
    }
    if (pathname !== "/api/login") {
      if (!session) {
        return { ok: false, status: 401, error: "请先输入口令登录工作台" };
      }
      const csrfHeader = String(
        request.headers["x-workbench-csrf"] || ""
      ).trim();
      if (!tokensMatch(csrfHeader, session.csrfToken)) {
        return {
          ok: false,
          status: 403,
          error: "工作台安全令牌无效，请刷新页面后重试",
        };
      }
    }
    return { ok: true, host, localLoopback, session };
  }

  if (!localLoopback && !session && pathname !== "/") {
    return { ok: false, status: 401, error: "请先输入口令登录工作台" };
  }
  return { ok: true, host, localLoopback, session };
}

async function createAudioGenerationPlan(unitId, modelId) {
  return new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      [audioController, "estimate", "--unit", unitId, "--model", modelId],
      {
        cwd: root,
        env: directNetworkEnvironment(process.env),
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      },
    );
    let output = "";
    let errors = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      output += chunk;
    });
    child.stderr.on("data", (chunk) => {
      errors += chunk;
    });
    child.once("error", reject);
    child.once("exit", (code) => {
      if (code !== 0) {
        reject(new Error(errors.trim() || "无法估算语音生成量"));
        return;
      }
      try {
        resolve(JSON.parse(output));
      } catch {
        reject(new Error("语音生成预估结果无效"));
      }
    });
  });
}

const server = http.createServer(async (request, response) => {
  try {
    const url = new URL(request.url || "/", `http://127.0.0.1:${port}`);
    const guard = validateRequest(request, url.pathname);
    if (!guard.ok) {
      response.writeHead(guard.status, {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-store",
      });
      response.end(JSON.stringify({ error: guard.error }));
      return;
    }
    if (url.pathname === "/api/login" && request.method === "POST") {
      const peerIp = String(request.socket?.remoteAddress || "unknown");
      if (!checkLoginRateLimit(peerIp)) {
        response.writeHead(429, {
          "content-type": "application/json; charset=utf-8",
          "cache-control": "no-store",
        });
        response.end(JSON.stringify({ error: "尝试次数过多，请一分钟后再试" }));
        return;
      }
      const body = await readJsonBody(request, 2048);
      if (!guard.localLoopback && !verifyPasscode(body.passcode)) {
        recordFailedLogin(peerIp);
        response.writeHead(401, {
          "content-type": "application/json; charset=utf-8",
          "cache-control": "no-store",
        });
        response.end(JSON.stringify({ error: "访问口令不正确" }));
        return;
      }
      loginAttempts.delete(peerIp);
      const { sessionId } = createSession();
      response.writeHead(200, {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-store",
        "set-cookie": `workbench_sid=${sessionId}; HttpOnly; SameSite=Strict; Path=/; Max-Age=43200`,
      });
      response.end(JSON.stringify({ ok: true }));
      return;
    }
    if (url.pathname === "/api/state" && request.method === "GET") {
      response.writeHead(200, {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-store",
      });
      response.end(JSON.stringify(await progressState()));
      return;
    }
    if (
      await handleAudioRequest(request, response, url, {
        projectRoot,
        repoRoot,
      })
    ) {
      return;
    }
    if (url.pathname === "/api/adopt" && request.method === "POST") {
      const body = await readJsonBody(request);
      if (
        typeof body.unitId !== "string" ||
        typeof body.versionId !== "string"
      ) {
        response.writeHead(400, {
          "content-type": "application/json; charset=utf-8",
        });
        response.end(JSON.stringify({ error: "缺少版本信息" }));
        return;
      }
      const result = await setAdoptedVersion(
        projectRoot,
        body.unitId,
        body.versionId
      );
      response.writeHead(200, {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-store",
      });
      response.end(JSON.stringify({ ok: true, ...result }));
      return;
    }
    if (url.pathname === "/api/feedback" && request.method === "POST") {
      const body = await readJsonBody(request);
      try {
        const feedback = await addUserFeedback(projectRoot, {
          unitId: body.unitId,
          versionId: body.versionId || "",
          anchorText: body.anchorText || "",
          comment: body.comment,
        });
        response.writeHead(201, {
          "content-type": "application/json; charset=utf-8",
          "cache-control": "no-store",
        });
        response.end(JSON.stringify({ ok: true, feedback }));
      } catch (error) {
        response.writeHead(400, {
          "content-type": "application/json; charset=utf-8",
          "cache-control": "no-store",
        });
        response.end(
          JSON.stringify({
            error: error instanceof Error ? error.message : "未能保存反馈",
          })
        );
      }
      return;
    }
    if (url.pathname === "/api/feedback/resolve" && request.method === "POST") {
      const body = await readJsonBody(request);
      try {
        const feedback = await resolveUserFeedback(projectRoot, {
          feedbackId: body.feedbackId,
        });
        response.writeHead(200, {
          "content-type": "application/json; charset=utf-8",
          "cache-control": "no-store",
        });
        response.end(JSON.stringify({ ok: true, feedback }));
      } catch (error) {
        response.writeHead(400, {
          "content-type": "application/json; charset=utf-8",
          "cache-control": "no-store",
        });
        response.end(
          JSON.stringify({
            error: error instanceof Error ? error.message : "未能更新反馈状态",
          })
        );
      }
      return;
    }
    if (url.pathname === "/api/audio/generate" && request.method === "POST") {
      const body = await readJsonBody(request);
      if (
        typeof body.unitId !== "string" ||
        !body.unitId.trim() ||
        typeof body.modelId !== "string" ||
        !body.modelId.trim()
      ) {
        response.writeHead(400, {
          "content-type": "application/json; charset=utf-8",
        });
        response.end(JSON.stringify({ error: "缺少翻译单元或语音模型" }));
        return;
      }
      const plan = audioGenerationPlans.get(body.planToken);
      if (
        !plan ||
        plan.unitId !== body.unitId ||
        plan.modelId !== body.modelId ||
        Date.now() - plan.createdAt > 5 * 60 * 1000
      ) {
        response.writeHead(409, {
          "content-type": "application/json; charset=utf-8",
        });
        response.end(JSON.stringify({ error: "请先查看并确认本次生成量" }));
        return;
      }
      const queueState = audioQueue.snapshot();
      const state = await progressState();
      if (queueState.active || queueState.waiting.length) {
        const conflict = audioConflict(
          state,
          queueState.active || queueState.waiting[0]
        );
        response.writeHead(409, {
          "content-type": "application/json; charset=utf-8",
        });
        response.end(JSON.stringify(conflict));
        return;
      }
      const unit = [...(state.frontMatter || []), ...state.parts]
        .flatMap((item) =>
          item.chapters
            ? item.chapters.flatMap((chapter) => chapter.sections || [])
            : item.sections || []
        )
        .find((item) => item.unit_id === body.unitId);
      if (unit?.adoptedVersionId !== plan.translationVersionId) {
        response.writeHead(409, {
          "content-type": "application/json; charset=utf-8",
        });
        response.end(JSON.stringify({ error: "采用的译文已经变化，请重新预估" }));
        return;
      }
      if (!unit?.adoptedVersionId) {
        response.writeHead(409, {
          "content-type": "application/json; charset=utf-8",
        });
        response.end(JSON.stringify({ error: "这一节还没有采用版本" }));
        return;
      }
      const model = unit.audio?.models?.find(
        (item) => item.id === body.modelId
      );
      if (!model) {
        response.writeHead(400, {
          "content-type": "application/json; charset=utf-8",
        });
        response.end(JSON.stringify({ error: "未知语音模型" }));
        return;
      }
      if (["generating", "queued"].includes(model.status)) {
        response.writeHead(409, {
          "content-type": "application/json; charset=utf-8",
        });
        response.end(JSON.stringify({ error: "这个模型已经在语音队列中" }));
        return;
      }
      if (!model.canGenerate) {
        response.writeHead(409, {
          "content-type": "application/json; charset=utf-8",
        });
        response.end(JSON.stringify({ error: "这个模型已有可用语音" }));
        return;
      }
      audioGenerationPlans.delete(body.planToken);
      const queued = audioQueue.enqueue(body.unitId, body.modelId);
      response.writeHead(202, {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-store",
      });
      response.end(
        JSON.stringify({
          ok: true,
          unitId: body.unitId,
          modelId: body.modelId,
          ...queued,
        })
      );
      return;
    }
    if (url.pathname === "/api/audio/plan" && request.method === "POST") {
      const body = await readJsonBody(request);
      if (
        typeof body.unitId !== "string" ||
        !body.unitId.trim() ||
        typeof body.modelId !== "string" ||
        !body.modelId.trim()
      ) {
        response.writeHead(400, {
          "content-type": "application/json; charset=utf-8",
        });
        response.end(JSON.stringify({ error: "缺少翻译单元或语音模型" }));
        return;
      }
      try {
        const estimate = await createAudioGenerationPlan(body.unitId, body.modelId);
        const planToken = randomUUID();
        audioGenerationPlans.set(planToken, {
          unitId: body.unitId,
          modelId: body.modelId,
          translationVersionId: estimate.translation_version_id,
          createdAt: Date.now(),
        });
        response.writeHead(200, {
          "content-type": "application/json; charset=utf-8",
          "cache-control": "no-store",
        });
        response.end(JSON.stringify({ ok: true, planToken, ...estimate }));
      } catch (error) {
        response.writeHead(500, {
          "content-type": "application/json; charset=utf-8",
        });
        response.end(
          JSON.stringify({
            error: error instanceof Error ? error.message : "无法估算语音生成量",
          }),
        );
      }
      return;
    }
    if (url.pathname === "/api/audio/patch" && request.method === "POST") {
      const body = await readJsonBody(request);
      const speechText =
        typeof body.speechText === "string"
          ? body.speechText.replace(/\s+/g, " ").trim()
          : "";
      if (
        typeof body.unitId !== "string" ||
        typeof body.translationVersionId !== "string" ||
        typeof body.baseAudioVersionId !== "string" ||
        typeof body.sentenceId !== "string" ||
        !speechText ||
        speechText.length > 1_200
      ) {
        response.writeHead(400, {
          "content-type": "application/json; charset=utf-8",
        });
        response.end(JSON.stringify({ error: "朗读修正信息不完整" }));
        return;
      }
      const state = await progressState();
      const unit = [...(state.frontMatter || []), ...state.parts]
        .flatMap((item) =>
          item.chapters
            ? item.chapters.flatMap((chapter) => chapter.sections || [])
            : item.sections || []
        )
        .find((item) => item.unit_id === body.unitId);
      const version = unit?.versions?.find(
        (item) =>
          item.id === body.translationVersionId &&
          item.id === unit.adoptedVersionId
      );
      const baseAudioVersion = version?.audio?.versions?.find(
        (item) =>
          item.id === body.baseAudioVersionId && item.status === "ready"
      );
      if (!version || !baseAudioVersion) {
        response.writeHead(409, {
          "content-type": "application/json; charset=utf-8",
        });
        response.end(
          JSON.stringify({ error: "只能修正当前采用译文的已完成语音" })
        );
        return;
      }
      const queued = audioQueue.enqueuePatch({
        unitId: body.unitId,
        modelId: baseAudioVersion.modelId,
        baseAudioVersionId: body.baseAudioVersionId,
        sentenceId: body.sentenceId,
        speechText,
      });
      response.writeHead(202, {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-store",
      });
      response.end(
        JSON.stringify({
          ok: true,
          unitId: body.unitId,
          modelId: baseAudioVersion.modelId,
          ...queued,
        })
      );
      return;
    }
    if (url.pathname === "/api/audio/adopt" && request.method === "POST") {
      const body = await readJsonBody(request);
      if (
        typeof body.unitId !== "string" ||
        typeof body.translationVersionId !== "string" ||
        typeof body.audioVersionId !== "string"
      ) {
        response.writeHead(400, {
          "content-type": "application/json; charset=utf-8",
        });
        response.end(JSON.stringify({ error: "缺少语音版本信息" }));
        return;
      }
      let result;
      try {
        result = await setAdoptedAudioVersion(
          projectRoot,
          body.unitId,
          body.translationVersionId,
          body.audioVersionId
        );
      } catch (error) {
        response.writeHead(409, {
          "content-type": "application/json; charset=utf-8",
          "cache-control": "no-store",
        });
        response.end(
          JSON.stringify({
            error: error instanceof Error ? error.message : "语音版本未能采用",
          })
        );
        return;
      }
      response.writeHead(200, {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-store",
      });
      response.end(JSON.stringify({ ok: true, ...result }));
      return;
    }
    if (url.pathname === "/api/audio/publish" && request.method === "POST") {
      const body = await readJsonBody(request);
      if (
        typeof body.unitId !== "string" ||
        typeof body.translationVersionId !== "string" ||
        typeof body.audioVersionId !== "string"
      ) {
        response.writeHead(400, {
          "content-type": "application/json; charset=utf-8",
        });
        response.end(JSON.stringify({ error: "缺少语音发布信息" }));
        return;
      }
      const state = await progressState();
      const unit = [...(state.frontMatter || []), ...state.parts]
        .flatMap((item) =>
          item.chapters
            ? item.chapters.flatMap((chapter) => chapter.sections || [])
            : item.sections || []
        )
        .find((item) => item.unit_id === body.unitId);
      const version = unit?.versions?.find(
        (item) => item.id === body.translationVersionId && item.adopted
      );
      const audioVersion = version?.audio?.versions?.find(
        (item) => item.id === body.audioVersionId && item.adopted
      );
      if (!audioVersion || audioVersion.status !== "ready") {
        response.writeHead(409, {
          "content-type": "application/json; charset=utf-8",
          "cache-control": "no-store",
        });
        response.end(
          JSON.stringify({ error: "只能上传当前采用且已经生成完成的语音" })
        );
        return;
      }
      let queued;
      try {
        queued = audioPublishQueue.enqueue({
          unitId: body.unitId,
          translationVersionId: body.translationVersionId,
          audioVersionId: body.audioVersionId,
        });
      } catch (error) {
        response.writeHead(503, {
          "content-type": "application/json; charset=utf-8",
          "cache-control": "no-store",
        });
        response.end(
          JSON.stringify({
            error: error instanceof Error ? error.message : "语音上传未能启动",
          })
        );
        return;
      }
      response.writeHead(202, {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-store",
      });
      response.end(JSON.stringify({ ok: true, ...queued }));
      return;
    }
    if (url.pathname === "/health") {
      response.writeHead(200, {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-store",
      });
      response.end(
        JSON.stringify({
          ok: true,
          storage: "local-files",
          audioPublishing: Boolean(audioPublishConfig),
        })
      );
      return;
    }
    if (url.pathname !== "/") {
      response.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
      response.end("Not found");
      return;
    }
    const securityHeaders = {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      "x-frame-options": "DENY",
      "referrer-policy": "same-origin",
      "content-security-policy":
        "default-src 'self'; img-src 'self' data: https:; media-src 'self' blob:; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'",
    };
    if (!guard.session) {
      response.writeHead(200, securityHeaders);
      response.end(renderLoginHtml());
      return;
    }
    const rawHtml = await readFile(htmlPath, "utf8");
    const html = rawHtml.replace(
      "</head>",
      `    <meta name="workbench-csrf" content="${guard.session.csrfToken}" />\n  </head>`
    );
    response.writeHead(200, securityHeaders);
    response.end(html);
  } catch (error) {
    console.error("[workbench] request error:", error instanceof Error ? error.message : "unknown");
    response.writeHead(500, {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
    });
    response.end(
      JSON.stringify({
        error: "无法处理工作台请求",
      })
    );
  }
});

server.listen(port, bindHost, () => {
  const localUrl = `http://127.0.0.1:${port}`;
  console.log(`Local URL: ${localUrl}`);
  if (!isLoopbackBind) {
    for (const ip of discoverLanAddresses()) {
      console.log(`LAN URL: http://${ip}:${port}`);
    }
  }
  if (process.argv.includes("--open")) {
    const child = spawn("cmd.exe", ["/c", "start", "", localUrl], {
      detached: true,
      stdio: "ignore",
      windowsHide: true,
    });
    child.unref();
  }
});
