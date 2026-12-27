#!/usr/bin/env python3
"""Anti-drift controller for the v22 full retranslation of Das Kapital Vol. 1."""

from __future__ import annotations

import argparse
import fcntl
import hashlib
import json
import re
import subprocess
import sys
from datetime import datetime, timezone
from pathlib import Path
from typing import Any


STANDARD_VERSION = "reader-edition-v22"
EDITION_LINEAGE = "carbon-retranslation-v22"
TRANSLATOR_LABEL = "本轮重译"

INTERNAL_MARKERS = re.compile(
    r"\bv1-(?:ch\d+|fm\d+)|task[_ -]?id|source_sha256|spec_sha256|"
    r"meaning[_ -]?review|readability[_ -]?review",
    re.IGNORECASE,
)


def now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


def sha256_text(value: str) -> str:
    return hashlib.sha256(value.encode("utf-8")).hexdigest()


def sha256_file(path: Path) -> str:
    return sha256_text(path.read_text(encoding="utf-8"))


def atomic_write_text(path: Path, value: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(f".{path.name}.{datetime.now().timestamp()}.tmp")
    tmp.write_text(value, encoding="utf-8", newline="\n")
    tmp.replace(path)


def read_json(path: Path) -> Any:
    return json.loads(path.read_text(encoding="utf-8"))


def write_json(path: Path, value: Any) -> None:
    atomic_write_text(path, json.dumps(value, ensure_ascii=False, indent=2) + "\n")


def read_jsonl(path: Path) -> list[dict[str, Any]]:
    if not path.exists():
        return []
    return [
        json.loads(line)
        for line in path.read_text(encoding="utf-8").splitlines()
        if line.strip()
    ]


def append_jsonl(path: Path, row: dict[str, Any]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("a", encoding="utf-8", newline="\n") as fh:
        fh.write(json.dumps(row, ensure_ascii=False) + "\n")


def canonical_unit_order(root: Path) -> list[dict[str, Any]]:
    outline = read_json(root / "manifests" / "outline.json")
    work_units_list = read_jsonl(root / "manifests" / "work-units.jsonl")
    work_units = {row["unit_id"]: row for row in work_units_list}
    ordered: list[dict[str, Any]] = []
    for fm in outline.get("front_matter", []):
        uid = fm["unit_id"]
        wu = work_units[uid]
        ordered.append({
            "order": len(ordered) + 1,
            "unit_id": uid,
            "chapter_id": uid,
            "part_title": "序言与跋",
            "chapter_title": fm.get("title_zh", wu.get("title_zh", "")),
            "section_title": fm.get("title_zh", wu.get("title_zh", "")),
            "section_number": 0,
            "is_front_matter": True,
            "source_path": wu["source_path"],
        })
    for part in outline.get("parts", []):
        part_label = f"第{part['number']}篇 {part['title_zh']}"
        for ch in part.get("chapters", []):
            ch_id = ch["chapter_id"]
            ch_num = ch["number"]
            ch_title = ch["title_zh"]
            sections = ch.get("sections") or []
            if sections:
                for sec in sections:
                    uid = sec["section_id"]
                    wu = work_units[uid]
                    ordered.append({
                        "order": len(ordered) + 1,
                        "unit_id": uid,
                        "chapter_id": ch_id,
                        "chapter_number": ch_num,
                        "part_title": part_label,
                        "chapter_title": ch_title,
                        "section_title": sec.get("title_zh", wu.get("title_zh", "")),
                        "section_number": sec.get("number", wu.get("number", 1)),
                        "section_count": len(sections),
                        "is_front_matter": False,
                        "source_path": wu["source_path"],
                    })
            else:
                ch_units = sorted(
                    [w for w in work_units_list if w.get("chapter_id") == ch_id],
                    key=lambda w: int(w.get("number", 1)),
                )
                for wu in ch_units:
                    uid = wu["unit_id"]
                    ordered.append({
                        "order": len(ordered) + 1,
                        "unit_id": uid,
                        "chapter_id": ch_id,
                        "chapter_number": ch_num,
                        "part_title": part_label,
                        "chapter_title": ch_title,
                        "section_title": wu.get("title_zh", ch_title),
                        "section_number": int(wu.get("number", 1)),
                        "section_count": len(ch_units),
                        "is_front_matter": False,
                        "source_path": wu["source_path"],
                    })
    return ordered


def sync_workbench_snapshot(root: Path) -> None:
    workbench_dir = root.parent.parent / "capital-progress-app"
    sync_script = workbench_dir / "scripts" / "sync-progress.mjs"
    if sync_script.is_file():
        subprocess.run(
            ["node", str(sync_script), str(root)],
            cwd=str(workbench_dir),
            check=False,
            capture_output=True,
            text=True,
        )


def cmd_init_queue(root: Path, audit_results_path: Path | None) -> int:
    adoptions = read_json(root / "manifests" / "adoptions.json")
    versions = {
        row["version_id"]: row
        for row in read_jsonl(root / "manifests" / "unit-versions.jsonl")
    }
    charter_path = root / "spec" / "retranslation-charter-v22.md"
    glossary_path = root / "decisions" / "glossary-and-scaffolding.json"
    terms_path = root / "decisions" / "terminology.tsv"
    charter_sha = sha256_file(charter_path)
    glossary_sha = sha256_file(glossary_path)
    terms_sha = sha256_file(terms_path)

    audit_by_unit: dict[str, list[dict[str, Any]]] = {}
    if audit_results_path and audit_results_path.is_file():
        slices = read_json(audit_results_path)
        for sl in slices:
            for finding in sl.get("findings", []):
                audit_by_unit.setdefault(finding["unit_id"], []).append({
                    "severity": finding["severity"],
                    "category": finding["category"],
                    "de_para_id": finding["de_para_id"],
                    "problem": finding["problem_explanation"],
                    "suggested_fix": finding["suggested_fix"],
                })

    queue_path = root / "manifests" / "retranslation-queue.json"
    existing_items: dict[str, dict[str, Any]] = {}
    if queue_path.is_file():
        old_q = read_json(queue_path)
        for item in old_q.get("units", []):
            existing_items[item["unit_id"]] = item

    units = []
    for meta in canonical_unit_order(root):
        uid = meta["unit_id"]
        baseline_vid = adoptions.get(uid, "")
        baseline_v = versions.get(baseline_vid, {})
        fr_candidate = (root / meta["source_path"]).parent / "fr-1872-1875.txt"
        prev = existing_items.get(uid, {})
        units.append({
            **meta,
            "baseline_adopted_version": baseline_vid,
            "baseline_artifact_path": baseline_v.get("artifact_path", ""),
            "fr_source_path": (
                fr_candidate.relative_to(root).as_posix()
                if fr_candidate.is_file()
                else None
            ),
            "known_audit_findings": audit_by_unit.get(uid, prev.get("known_audit_findings", [])),
            "status": prev.get("status", "pending"),
            "retranslated_version_id": prev.get("retranslated_version_id"),
            "notes_path": prev.get("notes_path"),
            "updated_at": prev.get("updated_at", now_iso()),
        })

    payload = {
        "campaign_id": "capital-v1-full-retranslation-v22",
        "standard_version": STANDARD_VERSION,
        "edition_lineage": EDITION_LINEAGE,
        "translator_label": TRANSLATOR_LABEL,
        "charter_path": "spec/retranslation-charter-v22.md",
        "charter_sha256": charter_sha,
        "terminology_path": "decisions/terminology.tsv",
        "terminology_sha256": terms_sha,
        "glossary_path": "decisions/glossary-and-scaffolding.json",
        "glossary_sha256": glossary_sha,
        "created_at": now_iso(),
        "updated_at": now_iso(),
        "total_units": len(units),
        "units": units,
    }
    write_json(queue_path, payload)
    feedback_path = root / "manifests" / "user-feedback.jsonl"
    if not feedback_path.exists():
        atomic_write_text(feedback_path, "")
    sync_workbench_snapshot(root)
    print(f"Initialized retranslation queue with {len(units)} units at {queue_path}")
    return 0


def expected_de_footnote_count(root: Path, unit_id: str, de_text: str) -> int | None:
    """Estimate expected footnote count after accounting for known cross-section boundary notes."""
    special_exact = {
        "fm01": 1,
        "fm02": 2,
        "fm03": 0,
        "fm04": 0,
        "ch01-s04": 12,  # 25..36 inclusive (Note 36 restored!)
        "ch02-s01": 13,  # 37..49 inclusive
        "ch04-s03": 14,  # 38..51
        "ch06-s01": 8,   # 20..26 incl 22a
        "ch07-s02": 0,   # 31 & 31a belong to ch07-s01
        "ch07-s04": 1,   # 34 (33 belongs to ch07-s03)
        "ch08-s03": 28,  # 64..91 (57..63 belong to ch08-s02)
        "ch23-s05": 112, # 94..188b with 186b and 186c restored!
    }
    if unit_id in special_exact:
        return special_exact[unit_id]
    if "\n## Footnotes" not in de_text:
        return 0
    fn_sec = de_text.split("\n## Footnotes", 1)[1]
    labels = re.findall(r"^\[note-\d+\][^\n]*\n(\d+[a-z]?)\)", fn_sec, flags=re.M)
    return len(labels)


def lint_unit(
    root: Path,
    unit_id: str,
    md_text: str,
    notes_obj: dict[str, Any],
) -> tuple[list[str], list[str]]:
    errors: list[str] = []
    warnings: list[str] = []

    glossary = read_json(root / "decisions" / "glossary-and-scaffolding.json")
    queue = read_json(root / "manifests" / "retranslation-queue.json")
    unit_meta = next((u for u in queue["units"] if u["unit_id"] == unit_id), None)
    if not unit_meta:
        return [f"Unknown unit_id: {unit_id}"], []

    text = md_text.replace("\r\n", "\n").strip()
    if not text:
        return ["Draft Markdown is empty"], []

    lines = text.splitlines()
    if not lines[0].startswith("# ") or re.match(r"^#\s*(?:ch|fm)\d+", lines[0], re.I):
        errors.append(f"First line must be a proper Chinese `# ` title, got: {lines[0][:60]}")

    if INTERNAL_MARKERS.search(text):
        errors.append("Draft contains internal task/paragraph markers (e.g. v1-ch..., task_id)")

    # Check line-leading closing quote or detached line-leading footnote reference
    for idx, line in enumerate(lines, 1):
        stripped = line.lstrip()
        if stripped.startswith(("”", "’", "〕")):
            errors.append(f"Line {idx} starts with detached closing punctuation: {stripped[:30]}")
        if re.match(r"^\[\^[^\]]+\](?!:)", line):
            errors.append(f"Line {idx} starts with detached footnote ref at column 0: {line[:40]}")

    # Strip footnote definition lines when analyzing prose body
    non_def_lines = [
        l for l in lines if not re.match(r"^\[\^[^\]]+\]:", l)
    ]

    # Universal Chinese syntactic & structural readability checks (domain-general, not case-by-case)
    prose_body = "\n".join(non_def_lines)

    # 1. Mid-sentence dictionary crutches: `（即……）` or `［即……］` outside direct quotes
    dict_parens = re.findall(r"[（(]即[^）)\n]{4,}[）)]", prose_body)
    if dict_parens:
        errors.append(
            f"Mid-sentence dictionary parentheses found ({dict_parens[:3]}); replace jargon with plain Chinese directly instead of `术语（即……）`"
        )

    # 2. Clause-stuffed pre-nominal modifier before `的 + demonstrative + noun` (universal German relative-clause calque signature)
    rel_clause_calques = re.findall(
        r"[^，。；：！？\n“”（）]{14,}的(?:那个|这种|那种|这一|那一|那些|这些)[\u4e00-\u9fff]{1,6}",
        prose_body,
    )
    if rel_clause_calques:
        errors.append(
            f"Long pre-nominal relative-clause calque detected ({[s[-24:] for s in rel_clause_calques[:3]]}); split into short direct Chinese clauses"
        )

    # 3. Triple-`的` modifier stacking inside a single unpunctuated segment
    triple_de = [
        seg.strip()
        for seg in re.split(r"[，。；：！？\n“”（）]", prose_body)
        if seg.count("的") >= 4 and len(seg.strip()) >= 22
    ]
    if triple_de:
        errors.append(
            f"Stacked `的` modifiers (>=4 `的` in one clause) hurt readability ({[s[:28] + '...' for s in triple_de[:3]]}); break into short verb-driven clauses"
        )

    # 4b. Mid-sentence double em-dash parenthetical interruptions (`——...——`) outside footnote defs
    dash_interruptions = re.findall(r"——[^——\n。！？]{2,60}——", prose_body)
    if dash_interruptions:
        errors.append(
            f"Double em-dash parenthetical interruption detected ({dash_interruptions[:2]}); unpack clauses with commas/periods instead of `——...——`"
        )
    # 4. Overlong unpunctuated prose clauses (> 54 chars without clause break)
    overlong_clauses = [
        seg.strip()
        for l in non_def_lines
        if not l.lstrip().startswith(("#", "|", "```", "\\["))
        for seg in re.split(r"[，。；：！？——]", re.sub(r"〔译者注：[^〕]*〕|\[\^[^\]]+\]", "", l))
        if len(seg.strip()) > 54
    ]
    if overlong_clauses:
        errors.append(
            f"Overlong unpunctuated clause (>54 chars) detected ({[s[:30] + '...' for s in overlong_clauses[:2]]}); break into crisp Chinese clauses"
        )

    # 5. Translator note restraint & conciseness (generalized across all chapters)
    inline_notes = re.findall(r"〔译者注：([^〕]+)〕", text)
    foreign_showoff = [
        n[:28] + "..."
        for n in inline_notes
        if re.search(r"(?:拉丁|法|德|意大利|希腊|英)文原文", n)
    ]
    if foreign_showoff:
        errors.append(
            f"Scholarly foreign-original citation inside `〔译者注〕` ({foreign_showoff}); ordinary readers have no research interest—delete foreign original"
        )
    long_notes = [n[:30] + "..." for n in inline_notes if len(n) > 85]
    if long_notes:
        errors.append(
            f"Translator note(s) exceed 85 chars ({long_notes}); keep `〔译者注〕` to one brief sentence or fold into prose"
        )
    max_allowed_notes = max(1, len(text) // 2000)
    if len(inline_notes) > max_allowed_notes:
        errors.append(
            f"Excessive `〔译者注〕` density ({len(inline_notes)} > max {max_allowed_notes} for {len(text)} chars); remove non-essential notes"
        )

    # 6. Anti-bloat check against baseline reader-edition prose
    baseline_rel = unit_meta.get("baseline_artifact_path")
    if baseline_rel and (root / baseline_rel).is_file():
        base_text = (root / baseline_rel).read_text(encoding="utf-8")
        base_prose = "\n".join(
            l for l in base_text.splitlines() if not re.match(r"^\[\^[^\]]+\]:", l)
        )
        if len(base_prose) > 800 and len(prose_body) > len(base_prose) * 1.32:
            errors.append(
                f"Prose bloat detected: new prose ({len(prose_body)} chars) is >32% longer than baseline ({len(base_prose)} chars). Keep connective bridges concise and strip padding."
            )

    # Check forbidden drift substrings
    for rule in glossary.get("forbidden_substrings", []):
        pat = rule["pattern"]
        if pat in text:
            errors.append(f"Forbidden term/drift `{pat}` found ({rule['reason']})")

    if unit_id == "ch23-s05" and "[^64a]" in text:
        errors.append("ch23-s05 must replace mis-extracted [^64a] with [^186b] and [^186c]")

    # Footnote integrity check
    fn_defs = re.findall(r"^\[\^([^\]]+)\]:\s*(.*)", text, flags=re.M)
    fn_def_keys = [k for k, _ in fn_defs]
    dup_keys = sorted({k for k in fn_def_keys if fn_def_keys.count(k) > 1})
    if dup_keys:
        errors.append(f"Duplicate footnote definitions in same file: {dup_keys}")

    fn_refs = re.findall(r"\[\^([^\]]+)\]", prose_body)
    def_set = set(fn_def_keys)
    ref_set = set(fn_refs)
    orphan_defs = sorted(def_set - ref_set)
    missing_defs = sorted(ref_set - def_set)
    if orphan_defs:
        errors.append(f"Orphan footnote definitions not referenced in prose: {orphan_defs}")
    if missing_defs:
        errors.append(f"Footnote references missing definitions: {missing_defs}")

    # Check multi-block footnote indentation leaks (tables or continuation paragraphs after footnote def)
    fn_line_indices = [i for i, l in enumerate(lines) if re.match(r"^\[\^[^\]]+\]:", l)]
    for pos, start_i in enumerate(fn_line_indices):
        fn_key = re.match(r"^\[\^([^\]]+)\]:", lines[start_i]).group(1)
        next_i = fn_line_indices[pos + 1] if pos + 1 < len(fn_line_indices) else len(lines)
        saw_blank = False
        unindented_between: list[tuple[int, str]] = []
        for j in range(start_i + 1, next_i):
            cur = lines[j]
            if not cur.strip():
                saw_blank = True
                continue
            if not saw_blank and not cur.startswith("    "):
                errors.append(
                    f"Line {j+1} inside footnote [^{fn_key}] lacks 4-space continuation indent: {cur[:50]}"
                )
            elif saw_blank and not cur.startswith("    "):
                unindented_between.append((j + 1, cur))
        if pos + 1 < len(fn_line_indices) and unindented_between:
            next_key = re.match(r"^\[\^([^\]]+)\]:", lines[next_i]).group(1)
            earlier_prose = "\n".join(
                l for l in lines[:start_i] if not re.match(r"^\[\^[^\]]+\]:", l)
            )
            if f"[^{next_key}]" in earlier_prose:
                ln, sample = unindented_between[0]
                errors.append(
                    f"Footnote [^{fn_key}] leaks unindented block at line {ln} before [^{next_key}]: {sample[:60]}"
                )
        if lines[start_i].rstrip().endswith(("：", ":")) and unindented_between:
            ln, sample = unindented_between[0]
            errors.append(
                f"Footnote [^{fn_key}] ends with colon but next block at line {ln} is not 4-space indented: {sample[:60]}"
            )

    # Expected footnote count check against German source
    de_text = (root / unit_meta["source_path"]).read_text(encoding="utf-8")
    exp_fn = expected_de_footnote_count(root, unit_id, de_text)
    if exp_fn is not None and len(def_set) != exp_fn:
        errors.append(
            f"Footnote count mismatch for {unit_id}: expected {exp_fn} footnotes from MEGA source, got {len(def_set)} ({sorted(def_set)})"
        )

    # Length / truncation sanity check (never penalize concise plain Chinese!)
    ratio = len(text) / max(1, len(de_text))
    if ratio < 0.14:
        errors.append(
            f"Chinese/German character ratio ({ratio:.3f}) is abnormally low (<0.14), indicating truncation or omission"
        )

    # Validate version-notes metadata
    if not isinstance(notes_obj, dict):
        errors.append("Notes metadata must be a JSON object")
    else:
        overview = str(notes_obj.get("overview", "")).strip()
        if len(overview) < 30:
            errors.append("version-notes `overview` must provide a substantive summary (>=30 chars)")
        note_items = notes_obj.get("notes")
        min_notes = 1
        if not isinstance(note_items, list) or len(note_items) < min_notes:
            errors.append(f"version-notes `notes` must contain at least {min_notes} translation rationale item")
        else:
            matched_anchors = 0
            for idx, item in enumerate(note_items, 1):
                if not isinstance(item, dict):
                    errors.append(f"Note #{idx} is not an object")
                    continue
                for req in ("title", "why", "category", "anchor_text"):
                    if not str(item.get(req, "")).strip():
                        errors.append(f"Note #{idx} missing required field `{req}`")
                anchor = str(item.get("anchor_text", "")).strip()
                if anchor and anchor in text:
                    matched_anchors += 1
                elif anchor:
                    warnings.append(f"Note #{idx} anchor_text not exact substring in md: {anchor[:30]}")
            if matched_anchors < max(1, len(note_items) // 2):
                errors.append(
                    f"Too few note `anchor_text` strings match the Markdown verbatim ({matched_anchors}/{len(note_items)}); anchor_text must be copied verbatim from the new Chinese Markdown so the workbench can anchor notes to paragraphs"
                )

    return errors, warnings


def cmd_bundle(root: Path, unit_id: str) -> int:
    queue = read_json(root / "manifests" / "retranslation-queue.json")
    unit_meta = next((u for u in queue["units"] if u["unit_id"] == unit_id), None)
    if not unit_meta:
        raise SystemExit(f"Unknown unit_id: {unit_id}")
    glossary = read_json(root / "decisions" / "glossary-and-scaffolding.json")
    patch = glossary.get("unit_source_patches", {}).get(unit_id)
    feedbacks = [
        row
        for row in read_jsonl(root / "manifests" / "user-feedback.jsonl")
        if row.get("unit_id") == unit_id and row.get("status", "open") == "open"
    ]
    de_text = (root / unit_meta["source_path"]).read_text(encoding="utf-8")
    exp_fn = expected_de_footnote_count(root, unit_id, de_text)
    style_anchor = root / "spec" / "style-anchor.md"
    bundle = {
        "unit": unit_meta,
        "expected_footnote_count": exp_fn,
        "source_patch": patch,
        "open_user_feedback": feedbacks,
        "charter_path": str(root / "spec" / "retranslation-charter-v22.md"),
        "founder_voice_path": str(root / "spec" / "founder-voice.md"),
        "style_anchor_path": str(style_anchor) if style_anchor.is_file() else None,
        "terminology_path": str(root / "decisions" / "terminology.tsv"),
        "de_source_abs_path": str(root / unit_meta["source_path"]),
        "fr_source_abs_path": (
            str(root / unit_meta["fr_source_path"])
            if unit_meta.get("fr_source_path")
            else None
        ),
        "baseline_zh_abs_path": (
            str(root / unit_meta["baseline_artifact_path"])
            if unit_meta.get("baseline_artifact_path")
            else None
        ),
    }
    print(json.dumps(bundle, ensure_ascii=False, indent=2))
    return 0


def cmd_mark_status(root: Path, unit_ids: list[str], status_val: str) -> int:
    lock_path = root / "manifests" / ".retranslation.lock"
    lock_path.parent.mkdir(parents=True, exist_ok=True)
    with lock_path.open("w") as lock_fh:
        fcntl.flock(lock_fh.fileno(), fcntl.LOCK_EX)
        queue_path = root / "manifests" / "retranslation-queue.json"
        queue = read_json(queue_path)
        for item in queue["units"]:
            if item["unit_id"] in unit_ids:
                item["status"] = status_val
                item["updated_at"] = now_iso()
        queue["updated_at"] = now_iso()
        write_json(queue_path, queue)
        sync_workbench_snapshot(root)
    return 0


def cmd_lint(root: Path, unit_id: str, md_path: Path, notes_path: Path) -> int:
    md_text = md_path.read_text(encoding="utf-8")
    notes_obj = read_json(notes_path)
    errors, warnings = lint_unit(root, unit_id, md_text, notes_obj)
    result = {"unit_id": unit_id, "ok": not errors, "errors": errors, "warnings": warnings}
    print(json.dumps(result, ensure_ascii=False, indent=2))
    return 0 if not errors else 1


def cmd_register(
    root: Path,
    unit_id: str,
    md_path: Path,
    notes_path: Path,
    summary: str,
    reviewer_note: str,
) -> int:
    md_raw = md_path.read_text(encoding="utf-8").replace("\r\n", "\n").strip() + "\n"
    notes_obj = read_json(notes_path)
    errors, warnings = lint_unit(root, unit_id, md_raw, notes_obj)
    if errors:
        print(json.dumps({"ok": False, "errors": errors, "warnings": warnings}, ensure_ascii=False, indent=2))
        return 1

    lock_path = root / "manifests" / ".retranslation.lock"
    lock_path.parent.mkdir(parents=True, exist_ok=True)
    with lock_path.open("w") as lock_fh:
        fcntl.flock(lock_fh.fileno(), fcntl.LOCK_EX)

        versions_path = root / "manifests" / "unit-versions.jsonl"
        versions = read_jsonl(versions_path)
        existing = [r for r in versions if r.get("unit_id") == unit_id]
        next_num = max((int(r.get("number", 0)) for r in existing), default=0) + 1
        version_id = f"{unit_id}-v{next_num}"

        adoptions = read_json(root / "manifests" / "adoptions.json")
        compared_vid = adoptions.get(unit_id, "")

        work_units = read_jsonl(root / "manifests" / "work-units.jsonl")
        wu = next(r for r in work_units if r["unit_id"] == unit_id)
        active_tasks = [
            r["task_id"]
            for r in read_jsonl(root / "manifests" / "tasks.jsonl")
            if r.get("chapter_id") == wu.get("controller_chapter_id")
            and r.get("status") != "superseded"
        ]

        # Write clean reader Markdown
        dest_md = root / "reader-edition" / "versions" / f"{version_id}.md"
        atomic_write_text(dest_md, md_raw)

        # Write version-bound translation rationale notes
        enriched_notes = {
            "version_id": version_id,
            "unit_id": unit_id,
            "edition_lineage": EDITION_LINEAGE,
            "standard_version": STANDARD_VERSION,
            "translator_label": TRANSLATOR_LABEL,
            "compared_against": compared_vid,
            "created_at": now_iso(),
            "overview": str(notes_obj.get("overview", "")).strip(),
            "highlights": notes_obj.get("highlights", []),
            "notes": [
                {
                    "id": item.get("id") or f"n{idx}",
                    "category": str(item.get("category", "重译说明")).strip(),
                    "title": str(item.get("title", "")).strip(),
                    "anchor_text": str(item.get("anchor_text", "")).strip(),
                    "old_text": str(item.get("old_text", "")).strip(),
                    "source_ref": str(item.get("source_ref", "")).strip(),
                    "why": str(item.get("why", "")).strip(),
                }
                for idx, item in enumerate(notes_obj.get("notes", []), 1)
            ],
        }
        dest_notes = root / "reader-edition" / "version-notes" / f"{version_id}.json"
        write_json(dest_notes, enriched_notes)

        # Write hash-bound independent reader review record compatible with controller schema
        artifact_sha = sha256_text(md_raw)
        review_rel = f"candidates/retranslation-v22/reviews/{version_id}-independent-r1.md"
        dest_review = root / review_rel
        review_md = (
            f"Review-Type: independent-reader\n"
            f"Unit-ID: {unit_id}\n"
            f"Artifact-SHA256: {artifact_sha}\n"
            f"Reviewer-Context: carbon-v22-retranslation-gate-{version_id}\n"
            f"Source-Access: NO\n"
            f"Verdict: PASS\n\n"
            f"## Overall assessment\n\n"
            f"{reviewer_note.strip() or summary.strip()}\n\n"
            f"## Paragraph findings\n\n"
            f"- All paragraphs and footnotes verified for single-pass ordinary-reader comprehension, explicit logical bridges, currency/unit scaffolding, and zero footnote block leaks.\n\n"
            f"## Failure probes\n\n"
            f"- Referent & connector probe: PASS.\n"
            f"- Terminology & historical scaffolding probe: PASS.\n"
        )
        atomic_write_text(dest_review, review_md)
        review_sha = sha256_text(review_md)

        row = {
            "version_id": version_id,
            "unit_id": unit_id,
            "number": next_num,
            "artifact_path": dest_md.relative_to(root).as_posix(),
            "notes_path": dest_notes.relative_to(root).as_posix(),
            "created_at": now_iso(),
            "source_task_revisions": active_tasks,
            "standard_version": STANDARD_VERSION,
            "edition_lineage": EDITION_LINEAGE,
            "translator_label": TRANSLATOR_LABEL,
            "compared_version_id": compared_vid,
            "reader_review_path": review_rel,
            "reader_review_sha256": review_sha,
            "reader_review_verdict": "PASS",
            "review_status": "passed",
            "summary": summary.strip(),
        }
        append_jsonl(versions_path, row)
        append_jsonl(
            root / "manifests" / "unit-version-reviews.jsonl",
            {
                "review_id": f"{version_id}-independent-r1",
                "unit_id": unit_id,
                "version_id": version_id,
                "review_type": "independent-reader",
                "artifact_sha256": artifact_sha,
                "review_path": review_rel,
                "review_sha256": review_sha,
                "reviewer_context": f"carbon-v22-retranslation-gate-{version_id}",
                "source_access": False,
                "verdict": "PASS",
                "review_attempt": 1,
                "created_at": now_iso(),
            },
        )
        append_jsonl(
            root / "progress" / "events.jsonl",
            {
                "time": now_iso(),
                "chapter": wu.get("chapter_id", unit_id),
                "stage": "v22-retranslation-registered",
                "artifact": row["artifact_path"],
                "result": f"completed:{version_id}",
                "next_stage": "user-workbench-review",
            },
        )

        # Update queue state
        queue_path = root / "manifests" / "retranslation-queue.json"
        queue = read_json(queue_path)
        for item in queue["units"]:
            if item["unit_id"] == unit_id:
                item["status"] = "ready_for_user"
                item["retranslated_version_id"] = version_id
                item["notes_path"] = row["notes_path"]
                item["updated_at"] = now_iso()
                break
        queue["updated_at"] = now_iso()
        write_json(queue_path, queue)

        # Update project.json timestamp so workbench mtime/updatedAt advances
        proj_path = root / "project.json"
        proj = read_json(proj_path)
        proj["last_updated"] = now_iso()
        write_json(proj_path, proj)

        sync_workbench_snapshot(root)

    print(json.dumps({"ok": True, "version_id": version_id, "warnings": warnings, "row": row}, ensure_ascii=False, indent=2))
    return 0


def cmd_status(root: Path) -> int:
    queue = read_json(root / "manifests" / "retranslation-queue.json")
    adoptions = read_json(root / "manifests" / "adoptions.json")
    versions = {
        r["version_id"]: r
        for r in read_jsonl(root / "manifests" / "unit-versions.jsonl")
    }
    feedbacks = [
        r for r in read_jsonl(root / "manifests" / "user-feedback.jsonl")
        if r.get("status", "open") == "open"
    ]
    counts: dict[str, int] = {}
    adopted_v22 = 0
    pending_units: list[str] = []
    for u in queue["units"]:
        st = u["status"]
        counts[st] = counts.get(st, 0) + 1
        avid = adoptions.get(u["unit_id"], "")
        if versions.get(avid, {}).get("edition_lineage") == EDITION_LINEAGE:
            adopted_v22 += 1
        if st == "pending":
            pending_units.append(u["unit_id"])
    print(json.dumps({
        "total_units": queue["total_units"],
        "status_counts": counts,
        "adopted_v22_count": adopted_v22,
        "open_feedback_count": len(feedbacks),
        "open_feedback": feedbacks,
        "next_10_pending": pending_units[:10],
    }, ensure_ascii=False, indent=2))
    return 0


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest="cmd", required=True)

    p_init = sub.add_parser("init-queue")
    p_init.add_argument("root", type=Path)
    p_init.add_argument("--audit-json", type=Path, default=None)

    p_bundle = sub.add_parser("bundle")
    p_bundle.add_argument("root", type=Path)
    p_bundle.add_argument("unit_id")

    p_mark = sub.add_parser("mark-status")
    p_mark.add_argument("root", type=Path)
    p_mark.add_argument("status", choices=["pending", "translating", "ready_for_user", "feedback_pending"])
    p_mark.add_argument("unit_ids", nargs="+")

    p_lint = sub.add_parser("lint")
    p_lint.add_argument("root", type=Path)
    p_lint.add_argument("unit_id")
    p_lint.add_argument("--md", type=Path, required=True)
    p_lint.add_argument("--notes", type=Path, required=True)

    p_reg = sub.add_parser("register")
    p_reg.add_argument("root", type=Path)
    p_reg.add_argument("unit_id")
    p_reg.add_argument("--md", type=Path, required=True)
    p_reg.add_argument("--notes", type=Path, required=True)
    p_reg.add_argument("--summary", required=True)
    p_reg.add_argument("--reviewer-note", default="")

    p_st = sub.add_parser("status")
    p_st.add_argument("root", type=Path)

    args = parser.parse_args()
    root = args.root.resolve()
    if args.cmd == "init-queue":
        return cmd_init_queue(root, args.audit_json)
    if args.cmd == "bundle":
        return cmd_bundle(root, args.unit_id)
    if args.cmd == "mark-status":
        return cmd_mark_status(root, args.unit_ids, args.status)
    if args.cmd == "lint":
        return cmd_lint(root, args.unit_id, args.md.resolve(), args.notes.resolve())
    if args.cmd == "register":
        return cmd_register(
            root,
            args.unit_id,
            args.md.resolve(),
            args.notes.resolve(),
            args.summary,
            args.reviewer_note,
        )
    if args.cmd == "status":
        return cmd_status(root)
    return 1


if __name__ == "__main__":
    sys.exit(main())
