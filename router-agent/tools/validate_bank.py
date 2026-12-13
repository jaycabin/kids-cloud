#!/usr/bin/env python3
"""校验 kids-remote 答题题库。

约束与固件侧 quiz.sh 完全一致（不同版本固件请同步常量）：
  - 文件 <= 65536 字节，UTF-8，无 BOM
  - version == 1
  - questions 数组，1..200 条
  - id: ^[a-z0-9]{1,16}$，全局唯一
  - text: 1..600 字符，不含 CR/LF
  - options: 恰好 4 个，各 1..300 字符，不含 CR/LF
  - answer: "A" | "B" | "C" | "D"

用法：
  python3 tools/validate_bank.py firmware/bank/questions.json
退出码：0 通过，1 校验失败，2 用法/IO 错误。
"""

import json
import re
import sys

MAX_BYTES = 65536
MAX_QUESTIONS = 200
ID_RE = re.compile(r"^[a-z0-9]{1,16}$")
MAX_TEXT = 600
MAX_OPTION = 300
ANSWERS = {"A": 0, "B": 1, "C": 2, "D": 3}


def validate(path):
    errors = []
    warnings = []

    try:
        raw = open(path, "rb").read()
    except OSError as exc:
        return None, [f"无法读取: {exc}"], warnings

    if not raw:
        return None, ["文件为空"], warnings
    if len(raw) > MAX_BYTES:
        errors.append(f"文件 {len(raw)} 字节，超过上限 {MAX_BYTES}")

    if raw.startswith(b"\xef\xbb\xbf"):
        errors.append("文件带 UTF-8 BOM，必须去掉")
        raw = raw[3:]

    try:
        text = raw.decode("utf-8")
    except UnicodeDecodeError as exc:
        return None, [f"不是合法 UTF-8: {exc}"], warnings

    try:
        doc = json.loads(text)
    except json.JSONDecodeError as exc:
        return None, [f"JSON 解析失败: line {exc.lineno} col {exc.colno}: {exc.msg}"], warnings

    if not isinstance(doc, dict):
        return None, ["顶层必须是对象"], warnings

    if doc.get("version") != 1:
        errors.append(f'version 必须是数字 1，实际 {doc.get("version")!r}')

    questions = doc.get("questions")
    if not isinstance(questions, list):
        return None, errors + ["questions 必须是数组"], warnings

    if not 1 <= len(questions) <= MAX_QUESTIONS:
        errors.append(f"题目数 {len(questions)}，必须在 1..{MAX_QUESTIONS}")

    seen_ids = set()
    stats = {k: 0 for k in ANSWERS}

    for i, q in enumerate(questions):
        where = f"questions[{i}]"
        if not isinstance(q, dict):
            errors.append(f"{where}: 必须是对象")
            continue

        qid = q.get("id")
        if not isinstance(qid, str) or not ID_RE.match(qid):
            errors.append(f"{where}.id: 必须是 ^[a-z0-9]{{1,16}}$，实际 {qid!r}")
        else:
            if qid in seen_ids:
                errors.append(f"{where}.id: 重复 {qid!r}")
            seen_ids.add(qid)
            where = f"questions[{i}]({qid})"

        text_val = q.get("text")
        if not isinstance(text_val, str) or not 1 <= len(text_val) <= MAX_TEXT:
            errors.append(f"{where}.text: 长度必须在 1..{MAX_TEXT}，实际 {len(text_val) if isinstance(text_val, str) else type(text_val).__name__}")
        elif "\r" in text_val or "\n" in text_val:
            errors.append(f"{where}.text: 不能含换行")

        options = q.get("options")
        if not isinstance(options, list) or len(options) != 4:
            errors.append(f"{where}.options: 必须恰好 4 个，实际 {len(options) if isinstance(options, list) else type(options).__name__}")
        else:
            for j, opt in enumerate(options):
                if not isinstance(opt, str) or not 1 <= len(opt) <= MAX_OPTION:
                    errors.append(f"{where}.options[{j}]: 长度必须在 1..{MAX_OPTION}")
                elif "\r" in opt or "\n" in opt:
                    errors.append(f"{where}.options[{j}]: 不能含换行")
            if len(set(options)) != 4:
                warnings.append(f"{where}.options: 存在重复选项")

        answer = q.get("answer")
        if answer not in ANSWERS:
            errors.append(f'{where}.answer: 必须是 "A"|"B"|"C"|"D"，实际 {answer!r}')
        else:
            stats[answer] += 1

        extra = set(q.keys()) - {"id", "text", "options", "answer"}
        if extra:
            warnings.append(f"{where}: 固件会忽略额外字段 {sorted(extra)}")

    summary = {
        "questions": len(questions),
        "bytes": len(raw),
        "answers": stats,
    }
    return summary, errors, warnings


def main(argv):
    if len(argv) != 2:
        print("usage: validate_bank.py <questions.json>", file=sys.stderr)
        return 2
    summary, errors, warnings = validate(argv[1])
    if summary:
        print(f"questions={summary['questions']} bytes={summary['bytes']} "
              f"answers=A{summary['answers']['A']}/B{summary['answers']['B']}/"
              f"C{summary['answers']['C']}/D{summary['answers']['D']}")
    for w in warnings:
        print(f"WARN  {w}")
    for e in errors:
        print(f"ERROR {e}")
    if errors:
        print(f"FAIL  {len(errors)} error(s)")
        return 1
    print("OK")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
