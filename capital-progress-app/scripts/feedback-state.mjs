import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";

function parseJsonl(text) {
  return text
    .split(/\r?\n/)
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line));
}

async function optionalText(file) {
  try {
    return await readFile(file, "utf8");
  } catch (error) {
    if (error?.code === "ENOENT") return "";
    throw error;
  }
}

async function atomicWrite(file, content) {
  await mkdir(path.dirname(file), { recursive: true });
  const temp = path.join(
    path.dirname(file),
    `.${path.basename(file)}.${process.pid}.${Date.now()}.tmp`
  );
  await writeFile(temp, content, "utf8");
  await rename(temp, file);
}

async function touchProjectTimestamp(root, timestamp) {
  const projectPath = path.join(root, "project.json");
  const raw = await optionalText(projectPath);
  if (!raw.trim()) return;
  try {
    const project = JSON.parse(raw);
    project.last_updated = timestamp;
    await atomicWrite(projectPath, `${JSON.stringify(project, null, 2)}\n`);
  } catch {
    // Ignore optional timestamp bump errors in partial test fixtures
  }
}

export async function readUserFeedback(projectRoot) {
  const root = path.resolve(projectRoot);
  const feedbackPath = path.join(root, "manifests", "user-feedback.jsonl");
  const raw = await optionalText(feedbackPath);
  return raw.trim() ? parseJsonl(raw) : [];
}

export async function addUserFeedback(
  projectRoot,
  { unitId, versionId = "", anchorText = "", comment }
) {
  const root = path.resolve(projectRoot);
  const cleanUnitId = typeof unitId === "string" ? unitId.trim() : "";
  const cleanVersionId = typeof versionId === "string" ? versionId.trim() : "";
  const cleanAnchor =
    typeof anchorText === "string" ? anchorText.replace(/\s+/g, " ").trim() : "";
  const cleanComment = typeof comment === "string" ? comment.trim() : "";

  if (!cleanUnitId || !/^[A-Za-z0-9_-]{1,64}$/.test(cleanUnitId)) {
    const error = new Error("无效的翻译单元标识");
    error.code = "INVALID_UNIT";
    throw error;
  }
  if (cleanVersionId && !/^[A-Za-z0-9_.-]{1,80}$/.test(cleanVersionId)) {
    const error = new Error("无效的版本标识");
    error.code = "INVALID_VERSION";
    throw error;
  }
  if (!cleanComment || cleanComment.length > 4000) {
    const error = new Error("请填写 1 至 4000 字以内的反馈意见");
    error.code = "INVALID_COMMENT";
    throw error;
  }
  if (cleanAnchor.length > 1200) {
    const error = new Error("引用原文片段过长");
    error.code = "INVALID_ANCHOR";
    throw error;
  }

  const workUnitsPath = path.join(root, "manifests", "work-units.jsonl");
  const workUnitsRaw = await optionalText(workUnitsPath);
  if (workUnitsRaw.trim()) {
    const units = parseJsonl(workUnitsRaw);
    if (!units.some((item) => item.unit_id === cleanUnitId)) {
      const error = new Error("未找到对应的翻译单元");
      error.code = "UNKNOWN_UNIT";
      throw error;
    }
  }

  const existing = await readUserFeedback(root);
  const now = new Date().toISOString();
  const record = {
    id: `fb-${randomUUID().slice(0, 8)}`,
    unit_id: cleanUnitId,
    version_id: cleanVersionId,
    anchor_text: cleanAnchor,
    comment: cleanComment,
    status: "open",
    created_at: now,
  };
  existing.push(record);
  const feedbackPath = path.join(root, "manifests", "user-feedback.jsonl");
  await atomicWrite(
    feedbackPath,
    `${existing.map((item) => JSON.stringify(item)).join("\n")}\n`
  );
  await touchProjectTimestamp(root, now);
  return record;
}

export async function resolveUserFeedback(projectRoot, { feedbackId }) {
  const root = path.resolve(projectRoot);
  const cleanId = typeof feedbackId === "string" ? feedbackId.trim() : "";
  if (!cleanId) {
    const error = new Error("缺少反馈标识");
    error.code = "INVALID_FEEDBACK_ID";
    throw error;
  }
  const existing = await readUserFeedback(root);
  const target = existing.find((item) => item.id === cleanId);
  if (!target) {
    const error = new Error("未找到该条反馈");
    error.code = "FEEDBACK_NOT_FOUND";
    throw error;
  }
  const now = new Date().toISOString();
  target.status = target.status === "resolved" ? "open" : "resolved";
  target.resolved_at = target.status === "resolved" ? now : "";
  const feedbackPath = path.join(root, "manifests", "user-feedback.jsonl");
  await atomicWrite(
    feedbackPath,
    `${existing.map((item) => JSON.stringify(item)).join("\n")}\n`
  );
  await touchProjectTimestamp(root, now);
  return target;
}
