#!/usr/bin/env python3
"""把带年级/学科元数据的源题库编译成固件可读的 per-grade 题库。

源格式：firmware/bank/source/*.jsonl（每行一个对象，也接受 JSON 数组）
  {"grade":"g4","subject":"chinese","difficulty":1,"text":"...",
   "options":["...","...","...","..."],"answer":"B",
   "explain":"...","tags":["成语"]}

输出：firmware/bank/banks/questions.gN.json（v1 格式）+ manifest.json
约束与 validate_bank.py 一致：单库 <=200 题、<=64KB。
"""

import argparse
import collections
import glob
import hashlib
import json
import os
import re
import sys

PREFIX = {"math": "m", "chinese": "c", "english": "e", "science": "s", "life": "l"}
SUBJECT_ORDER = ["math", "chinese", "english", "science", "life"]
GRADES = [f"g{i}" for i in range(1, 13)] + ["guest"]
GRADE_RE = re.compile(r"^(g(?:[1-9]|1[0-2])|guest)$")
MAX_BANK_BYTES = 65536
MAX_BANK_QUESTIONS = 200


def norm_text(text):
    return re.sub(r"[\s，。、；：！？,.;:!?\"'“”‘’（）()《》\[\]【】]", "", text).lower()


def load_source(paths):
    records = []
    for path in paths:
        with open(path, "r", encoding="utf-8-sig") as fh:
            content = fh.read().strip()
        if not content:
            continue
        if content.startswith("["):
            rows = json.loads(content)
        else:
            rows = [json.loads(line) for line in content.splitlines() if line.strip()]
        for row in rows:
            row["_src"] = os.path.basename(path)
            records.append(row)
    return records


def validate_record(rec, lineno):
    errs = []
    where = f"#{lineno}"

    grade = rec.get("grade")
    if grade not in GRADES:
        errs.append(f"{where}: grade 非法 {grade!r}")
    subject = rec.get("subject")
    if subject not in PREFIX:
        errs.append(f"{where}: subject 非法 {subject!r}")
    if rec.get("difficulty") not in (1, 2, 3):
        errs.append(f"{where}: difficulty 必须是 1/2/3")

    text = rec.get("text")
    if not isinstance(text, str) or not 1 <= len(text) <= 600:
        errs.append(f"{where}: text 长度 1..600")
    elif "\r" in text or "\n" in text:
        errs.append(f"{where}: text 含换行")

    opts = rec.get("options")
    if not isinstance(opts, list) or len(opts) != 4:
        errs.append(f"{where}: options 必须 4 个")
    else:
        for j, opt in enumerate(opts):
            if not isinstance(opt, str) or not 1 <= len(opt) <= 300:
                errs.append(f"{where}: options[{j}] 长度 1..300")
            elif "\r" in opt or "\n" in opt:
                errs.append(f"{where}: options[{j}] 含换行")
        if len(set(opts)) != 4:
            errs.append(f"{where}: options 有重复")

    if rec.get("answer") not in ("A", "B", "C", "D"):
        errs.append(f"{where}: answer 必须是 A/B/C/D")

    explain = rec.get("explain", "")
    if explain is not None and (not isinstance(explain, str) or len(explain) > 200):
        errs.append(f"{where}: explain 最长 200 字")
    elif isinstance(explain, str) and ("\r" in explain or "\n" in explain):
        errs.append(f"{where}: explain 含换行")

    return errs


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--source", default="firmware/bank/source")
    ap.add_argument("--out", default="firmware/bank/banks")
    ap.add_argument("--strict", action="store_true", help="有 warning 也返回非零")
    args = ap.parse_args()

    paths = sorted(glob.glob(os.path.join(args.source, "*.jsonl")))
    if not paths:
        print(f"没有找到源文件: {args.source}/*.jsonl", file=sys.stderr)
        return 2

    records = load_source(paths)
    errors = []
    for i, rec in enumerate(records, 1):
        errors.extend(validate_record(rec, i))
    if errors:
        for e in errors[:50]:
            print(f"ERROR {e}")
        print(f"源数据有 {len(errors)} 处错误，终止")
        return 1

    by_grade = collections.defaultdict(list)
    seen = set()
    dup = 0
    for rec in records:
        key = (rec["grade"], norm_text(rec["text"]))
        if key in seen:
            dup += 1
            continue
        seen.add(key)
        by_grade[rec["grade"]].append(rec)

    os.makedirs(args.out, exist_ok=True)
    manifest = {}
    for grade in GRADES:
        rows = by_grade.get(grade, [])
        rows.sort(key=lambda r: (SUBJECT_ORDER.index(r["subject"]), r["id"] if "id" in r else norm_text(r["text"])))
        counters = collections.Counter()
        questions = []
        for rec in rows:
            subject = rec["subject"]
            counters[subject] += 1
            grade_key = "00" if grade == "guest" else grade[1:]
            qid = f"g{grade_key}{PREFIX[subject]}{counters[subject]:04d}"
            questions.append({
                "id": qid,
                "text": rec["text"],
                "options": rec["options"],
                "answer": rec["answer"],
            })
        if not questions:
            manifest[grade] = {"questions": 0, "bytes": 0, "sha256": None, "subjects": {}, "answers": {}}
            continue
        bank = {"version": 1, "questions": questions}
        payload = json.dumps(bank, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
        if len(questions) > MAX_BANK_QUESTIONS or len(payload) > MAX_BANK_BYTES:
            print(f"ERROR {grade}: {len(questions)} 题 / {len(payload)} 字节，超限")
            return 1
        out = os.path.join(args.out, f"questions.{grade}.json")
        with open(out, "wb") as fh:
            fh.write(payload)
        manifest[grade] = {
            "questions": len(questions),
            "bytes": len(payload),
            "sha256": hashlib.sha256(payload).hexdigest(),
            "subjects": dict(sorted(counters.items())),
            "answers": dict(collections.Counter(r["answer"] for r in rows)),
        }

    with open(os.path.join(args.out, "manifest.json"), "w", encoding="utf-8") as fh:
        json.dump(manifest, fh, ensure_ascii=False, indent=2)

    total = sum(v["questions"] for v in manifest.values())
    print(f"banks={len(manifest)} questions={total} skipped_duplicates={dup}")
    print(f"{'grade':<7}{'n':>4}{'bytes':>8}  subjects / answers")
    for grade in GRADES:
        m = manifest.get(grade, {"questions": 0, "bytes": 0, "subjects": {}, "answers": {}})
        subs = ",".join(f"{k}:{v}" for k, v in m["subjects"].items()) or "-"
        ans = "/".join(f"{k}{m['answers'].get(k, 0)}" for k in "ABCD")
        print(f"{grade:<7}{m['questions']:>4}{m['bytes']:>8}  {subs}  {ans}")
        n = m["questions"]
        if n >= 20:
            for letter in "ABCD":
                ratio = m["answers"].get(letter, 0) / n
                if ratio < 0.15 or ratio > 0.35:
                    print(f"WARN  {grade}: answer {letter} 占比 {ratio:.0%} 偏离 25%")
    return 0


if __name__ == "__main__":
    sys.exit(main())
