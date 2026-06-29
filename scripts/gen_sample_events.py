#!/usr/bin/env python3
"""
antibiotic-rule-fleet · M8 · mock HIS 脱敏样例事件生成器

用于生成 ≥500 条脱敏医嘱/处方事件样本，写入 seed/sample_events.jsonl。
事件类型分布：70% pass + 25% block + 5% escalate。

字段均使用占位标识（<EXAMPLE_PATIENT_ID_NNN> / <EXAMPLE_ORDER_ID_NNN>），
禁止生成任何可被误认为真实患者、住院号、批号、效期的内容。

用法：
  python scripts/gen_sample_events.py --count 600 --out seed/sample_events.jsonl
"""

import argparse
import json
import sys
from pathlib import Path


ATC_POOL = [
    # 70% 非限制级（正常事件主体）
    "J01AA01", "J01CA01", "J01CA04", "J01CE01", "J01DB01", "J01DC02",
    "J01EA01", "J01EB01", "J01FA01", "J01FA09",
    # 25% 限制级（更倾向 block）
    "J01CF02", "J01CR02", "J01DD01", "J01DD02", "J01DE01", "J01FF01", "J01GB01",
    # 5% 特殊级（更倾向 escalate）
    "J01DH02", "J01DH03", "J01DI01",
]

QUAL_POOL = ["resident", "attending", "infection_md", "no_qual"]


def decide_event_type(atc5: str, qual: str) -> str:
    """根据 ATC 与资格码决定事件类型：pass / block / escalate。"""
    tier = "non_restricted"
    if atc5 in {"J01CF02", "J01CR02", "J01DD01", "J01DD02", "J01DE01", "J01FF01", "J01GB01"}:
        tier = "restricted"
    elif atc5 in {"J01DH02", "J01DH03", "J01DI01"}:
        tier = "special"

    if qual == "no_qual":
        # 任意 tier + 无资格码 → block
        return "block"
    if tier == "non_restricted":
        return "pass"
    if tier == "restricted":
        if qual == "resident":
            return "block"
        return "pass"
    # special tier: 仅 infection_md 通过；其他 → escalate
    if qual == "infection_md":
        return "pass"
    return "escalate"


def make_event(idx: int, hospital_ids: list[str]) -> dict:
    atc5 = ATC_POOL[idx % len(ATC_POOL)]
    qual = QUAL_POOL[(idx * 7) % len(QUAL_POOL)]
    hospital_id = hospital_ids[idx % len(hospital_ids)]
    event_type = decide_event_type(atc5, qual)
    ts = f"2026-06-{(idx % 28) + 1:02d}T{(idx % 24):02d}:{(idx % 60):02d}:00+08:00"
    return {
        "event_id": f"ev-{idx:06d}",
        "order_id": f"<EXAMPLE_ORDER_ID_{idx:04d}>",
        "patient_pseudo_id": f"<EXAMPLE_PATIENT_ID_{idx:04d}>",
        "hospital_id": hospital_id,
        "atc5": atc5,
        "prescriber_qual": qual,
        "decision": event_type,
        "order_ts": ts,
        "decision_ts": ts,
        "agent_id": f"arb-agent-{hospital_id}",
        "channel_in": "mock_his",
        "_doc": "脱敏示例事件。所有 ID 均为占位，禁止替换为真实标识。",
    }


def main() -> int:
    p = argparse.ArgumentParser()
    p.add_argument("--count", type=int, default=600)
    p.add_argument("--hospitals", type=int, default=6)
    p.add_argument("--out", type=Path, default=Path("seed/sample_events.jsonl"))
    args = p.parse_args()

    if args.count < 500:
        print("error: --count must be >= 500 (per M8 spec)", file=sys.stderr)
        return 2

    hospital_ids = [f"H{n:03d}" for n in range(1, args.hospitals + 1)]

    args.out.parent.mkdir(parents=True, exist_ok=True)
    n_pass = n_block = n_escalate = 0
    with args.out.open("w", encoding="utf-8") as f:
        for i in range(args.count):
            ev = make_event(i, hospital_ids)
            n_pass += ev["decision"] == "pass"
            n_block += ev["decision"] == "block"
            n_escalate += ev["decision"] == "escalate"
            f.write(json.dumps(ev, ensure_ascii=False) + "\n")
    print(
        f"wrote {args.count} events to {args.out} "
        f"(pass={n_pass} block={n_block} escalate={n_escalate})"
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())
