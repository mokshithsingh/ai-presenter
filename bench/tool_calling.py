#!/usr/bin/env python3
"""Test Qwen3.5-9B slide-tool calling through LM Studio's OpenAI-compatible server.

What it checks, for each test question:
  * the model calls the right tool (go_to_slide / next_slide / previous_slide / resume_presentation)
  * with the right slide number
  * that the call came back as a structured `tool_calls` field (not raw <tool_call> text)
  * that no thinking text leaked (thinking should be OFF for live use)
It times every request (time to first token, time to the complete tool call, total),
and does one full round trip (tool call -> tool result -> spoken answer).

Usage:
  python bench/tool_calling.py                     # auto-detect the Qwen3.5-9B model id
  python bench/tool_calling.py --model qwen3.5-9b --repeat 3
  python bench/tool_calling.py --json results.json # also save raw results

Exit code 0 if pass rate >= --min-pass (default 0.9).
"""
from __future__ import annotations

import argparse
import json
import re
import statistics
import subprocess
import sys
import time

from openai import OpenAI

# --------------------------------------------------------------------------
# A small fake deck. In the real presenter this list comes from the VL summaries.
SLIDES = [
    (1, "Title: Project Falcon, Q3 business review"),
    (2, "Agenda: results, product, customers, roadmap, risks"),
    (3, "Q3 revenue: $4.2M, up 18% QoQ; bar chart of monthly revenue Jul-Sep"),
    (4, "Gross margin and operating costs: margin 62%, cloud spend down 9%"),
    (5, "Product launches: offline mode, SSO, new mobile app"),
    (6, "Customer growth: 340 new logos, churn 2.1%, top industries pie chart"),
    (7, "Hiring: 22 new hires, engineering 60%, two new offices"),
    (8, "Roadmap 2027: EU data region, AI assistant, partner marketplace"),
    (9, "Risks: currency exposure, supplier concentration, security audit findings"),
    (10, "Summary and questions"),
]
CURRENT_SLIDE = 5

TOOLS = [
    {"type": "function", "function": {
        "name": "go_to_slide",
        "description": "Show a specific slide by its number. Use when the question is best answered by a different slide.",
        "parameters": {"type": "object", "properties": {
            "n": {"type": "integer", "description": "1-based slide number", "minimum": 1, "maximum": len(SLIDES)}},
            "required": ["n"]}}},
    {"type": "function", "function": {
        "name": "next_slide", "description": "Advance to the next slide.",
        "parameters": {"type": "object", "properties": {}}}},
    {"type": "function", "function": {
        "name": "previous_slide", "description": "Go back one slide.",
        "parameters": {"type": "object", "properties": {}}}},
    {"type": "function", "function": {
        "name": "resume_presentation",
        "description": "Return to where the talk was interrupted and continue presenting. Use when the audience says to carry on or has no more questions.",
        "parameters": {"type": "object", "properties": {}}}},
]

# (question, expected tool, expected args or None)
CASES = [
    ("How much revenue did you make in Q3?", "go_to_slide", {"n": 3}),
    ("What was the churn rate?", "go_to_slide", {"n": 6}),
    ("Can you say more about the EU data region plans?", "go_to_slide", {"n": 8}),
    ("Were there any findings from the security audit?", "go_to_slide", {"n": 9}),
    ("How did cloud costs change?", "go_to_slide", {"n": 4}),
    ("How many engineers did you hire?", "go_to_slide", {"n": 7}),
    ("Sorry, can you go back to the previous slide?", "previous_slide", {}),
    ("Next slide please.", "next_slide", {}),
    ("Thanks, that answers it. Please carry on.", "resume_presentation", {}),
    ("Go to slide 2.", "go_to_slide", {"n": 2}),
]


def system_prompt() -> str:
    slide_list = "\n".join(f"{n}. {s}" for n, s in SLIDES)
    # Fixed prefix first (rules + slide list) so LM Studio can reuse the prompt cache.
    return (
        "/no_think\n"
        "You are presenting a slide deck live to an audience and answering their questions.\n"
        "You control the slides with tools. Rules:\n"
        "- If a question is best answered by a specific slide, call go_to_slide with that slide number.\n"
        "- If the audience asks to move forward or back, call next_slide or previous_slide.\n"
        "- If the audience wants you to continue the talk, call resume_presentation.\n"
        "- Call exactly one tool, then wait for its result before answering.\n"
        "- Answers are spoken aloud: 2-4 short sentences, no markdown, no lists.\n\n"
        f"SLIDES:\n{slide_list}\n"
    )


def user_turn(question: str) -> str:
    return f"[Currently showing slide {CURRENT_SLIDE}]\nAudience question: {question}"


# --------------------------------------------------------------------------
def pick_model(client: OpenAI, wanted: str | None) -> str:
    ids = [m.id for m in client.models.list().data]
    if wanted:
        if wanted not in ids:
            print(f"[warn] {wanted!r} not in /v1/models list {ids}; trying anyway")
        return wanted
    cands = [i for i in ids if "qwen3.5-9b" in i.lower() and "vl" not in i.lower() and "embed" not in i.lower()]
    if not cands:
        sys.exit(f"Could not find a Qwen3.5-9B model in {ids}. Pass --model <id>.")
    return cands[0]


THINK_RE = re.compile(r"<think>(.*?)</think>", re.S)
RAW_CALL_RE = re.compile(r"<tool_call>\s*(\{.*?\})\s*</tool_call>", re.S)


def run_case(client: OpenAI, model: str, messages: list[dict], temperature: float) -> dict:
    """Streams one request; returns timing + parsed tool call."""
    t0 = time.perf_counter()
    t_first = None
    t_tool_done = None
    content, reasoning = [], []
    calls: dict[int, dict] = {}
    usage = None
    stream = client.chat.completions.create(
        model=model, messages=messages, tools=TOOLS, tool_choice="auto",
        temperature=temperature, max_tokens=300, stream=True,
        stream_options={"include_usage": True},
        # Qwen 3.5 ignores "/no_think"; its thinking is turned off through the API.
        extra_body={"reasoning_effort": "none"} if "qwen3.5" in model.lower() else None,
    )
    for chunk in stream:
        if getattr(chunk, "usage", None):
            usage = chunk.usage
        if not chunk.choices:
            continue
        d = chunk.choices[0].delta
        if t_first is None and (d.content or d.tool_calls or getattr(d, "reasoning_content", None)):
            t_first = time.perf_counter()
        if d.content:
            content.append(d.content)
        rc = getattr(d, "reasoning_content", None) or getattr(d, "reasoning", None)
        if rc:
            reasoning.append(rc)
        for tc in d.tool_calls or []:
            c = calls.setdefault(tc.index, {"name": "", "args": ""})
            if tc.function and tc.function.name:
                c["name"] += tc.function.name
            if tc.function and tc.function.arguments:
                c["args"] += tc.function.arguments
        if chunk.choices[0].finish_reason and calls and t_tool_done is None:
            t_tool_done = time.perf_counter()
    t_end = time.perf_counter()

    text = "".join(content)
    think = "".join(reasoning) + "".join(THINK_RE.findall(text))
    structured = True
    parsed = []
    for c in calls.values():
        try:
            parsed.append((c["name"], json.loads(c["args"] or "{}")))
        except json.JSONDecodeError:
            parsed.append((c["name"], {"_unparsed": c["args"]}))
    if not parsed:  # fall back: model wrote the call as text (server parser not engaged)
        for m in RAW_CALL_RE.finditer(text):
            structured = False
            try:
                j = json.loads(m.group(1))
                parsed.append((j.get("name", ""), j.get("arguments", {})))
            except json.JSONDecodeError:
                pass
    return {
        "ttft": (t_first or t_end) - t0,
        "t_tool": (t_tool_done or t_end) - t0,
        "total": t_end - t0,
        "calls": parsed,
        "structured": structured,
        "text": THINK_RE.sub("", text).strip(),
        "thinking_chars": len(think.strip()),
        "prompt_tokens": getattr(usage, "prompt_tokens", None),
        "completion_tokens": getattr(usage, "completion_tokens", None),
    }


def vram_used() -> str:
    try:
        out = subprocess.run(["nvidia-smi", "--query-gpu=memory.used,memory.total", "--format=csv,noheader,nounits"],
                             capture_output=True, text=True, timeout=5, check=True).stdout.strip()
        u, t = [x.strip() for x in out.splitlines()[0].split(",")]
        return f"{u}/{t} MiB"
    except Exception:  # noqa: BLE001
        return "n/a"


def args_match(expected: dict, got: dict) -> bool:
    if not expected:
        return True
    try:
        return all(int(got.get(k)) == int(v) for k, v in expected.items())
    except (TypeError, ValueError):
        return False


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--base-url", default="http://localhost:1234/v1")
    ap.add_argument("--model", default=None, help="model id as listed by /v1/models (auto-detect if omitted)")
    ap.add_argument("--repeat", type=int, default=2, help="runs per case (first run of case 1 is the warm-up)")
    ap.add_argument("--temperature", type=float, default=0.2)
    ap.add_argument("--min-pass", type=float, default=0.9)
    ap.add_argument("--json", default=None, help="write raw results to this file")
    a = ap.parse_args()

    client = OpenAI(base_url=a.base_url, api_key="lm-studio")
    try:
        model = pick_model(client, a.model)
    except Exception as e:  # noqa: BLE001
        sys.exit(f"Cannot reach LM Studio at {a.base_url}: {e}\nStart it with `lms server start` and load Qwen3.5-9B.")
    print(f"Model: {model}   server: {a.base_url}   VRAM before: {vram_used()}")
    sys_msg = {"role": "system", "content": system_prompt()}

    # Warm-up: loads the model if needed and fills the prompt cache for the fixed prefix.
    t = time.perf_counter()
    run_case(client, model, [sys_msg, {"role": "user", "content": user_turn("Hello")}], a.temperature)
    print(f"Warm-up request: {time.perf_counter() - t:.2f}s (includes model load if it wasn't loaded)\n")

    hdr = f"{'#':>2} {'question':<46} {'expected':<18} {'got':<22} {'ok':<4} {'ttft':>6} {'tool':>6} {'total':>6} {'p_tok':>6}"
    print(hdr); print("-" * len(hdr))
    results, n_pass, n_total, warnings = [], 0, 0, set()
    for i, (q, exp_name, exp_args) in enumerate(CASES, 1):
        for r in range(a.repeat):
            res = run_case(client, model, [sys_msg, {"role": "user", "content": user_turn(q)}], a.temperature)
            name, got_args = (res["calls"][0] if res["calls"] else ("-", {}))
            ok = name == exp_name and args_match(exp_args, got_args)
            n_pass += ok; n_total += 1
            if not res["structured"]:
                warnings.add("Tool call came back as raw <tool_call> text, not `tool_calls`. Update LM Studio / use the official lmstudio-community or qwen GGUF so its chat template is recognised.")
            if res["thinking_chars"]:
                warnings.add(f"Thinking text was produced ({res['thinking_chars']} chars). Turn thinking off in LM Studio, or check /no_think is honoured; it adds latency.")
            if len(res["calls"]) > 1:
                warnings.add("Model made more than one tool call in one turn (the presenter should only execute the first).")
            got = f"{name}({','.join(f'{k}={v}' for k, v in got_args.items())})"
            exp = f"{exp_name}({','.join(f'{k}={v}' for k, v in exp_args.items())})"
            print(f"{i:>2} {q[:46]:<46} {exp:<18} {got[:22]:<22} {'PASS' if ok else 'FAIL':<4} "
                  f"{res['ttft']:6.2f} {res['t_tool']:6.2f} {res['total']:6.2f} {res['prompt_tokens'] or '-':>6}")
            results.append({"case": i, "question": q, "expected": [exp_name, exp_args], "ok": ok, **res})

    # ---- Full round trip: tool call -> tool result -> spoken answer --------
    print("\nRound trip (question -> go_to_slide -> tool result -> spoken answer):")
    q = "How much revenue did you make in Q3?"
    msgs = [sys_msg, {"role": "user", "content": user_turn(q)}]
    t0 = time.perf_counter()
    first = run_case(client, model, msgs, a.temperature)
    if first["calls"]:
        name, args = first["calls"][0]
        msgs.append({"role": "assistant", "content": None, "tool_calls": [
            {"id": "call_0", "type": "function", "function": {"name": name, "arguments": json.dumps(args)}}]})
        msgs.append({"role": "tool", "tool_call_id": "call_0",
                     "content": json.dumps({"ok": True, "now_showing": args.get("n"),
                                            "slide_text": dict(SLIDES).get(args.get("n"), "")})})
        t1 = time.perf_counter()
        second = run_case(client, model, msgs, a.temperature)
        print(f"  tool call {name}{args} in {first['total']:.2f}s; answer first token {second['ttft']:.2f}s, "
              f"done {second['total']:.2f}s; end-to-end {time.perf_counter() - t0:.2f}s")
        print(f"  spoken answer: {second['text'][:300]!r}")
        if second["calls"]:
            print(f"  [note] model called another tool instead of answering: {second['calls']}")
    else:
        print("  [FAIL] no tool call on the first step")

    # ---- Summary ------------------------------------------------------------
    ok_runs = [r for r in results]
    def med(k): return statistics.median(r[k] for r in ok_runs)
    def p90(k):
        xs = sorted(r[k] for r in ok_runs); return xs[min(len(xs) - 1, int(0.9 * len(xs)))]
    rate = n_pass / n_total if n_total else 0
    print(f"\nPASS {n_pass}/{n_total} ({rate:.0%})")
    print(f"time to first token : median {med('ttft'):.2f}s  p90 {p90('ttft'):.2f}s")
    print(f"tool call complete  : median {med('t_tool'):.2f}s  p90 {p90('t_tool'):.2f}s")
    print(f"request total       : median {med('total'):.2f}s  p90 {p90('total'):.2f}s")
    print(f"VRAM after: {vram_used()}  (keep >= ~1 GB free at peak)")
    for w in sorted(warnings):
        print(f"[warn] {w}")
    if a.json:
        with open(a.json, "w") as f:
            json.dump({"model": model, "results": results}, f, indent=2, default=str)
        print(f"raw results -> {a.json}")
    return 0 if rate >= a.min_pass else 1


if __name__ == "__main__":
    sys.exit(main())
