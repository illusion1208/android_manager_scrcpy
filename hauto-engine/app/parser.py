"""Python-like H-Auto DSL parser (100% compatible with Epic7 agent Workflows/*.txt)."""

from __future__ import annotations

import ast
import re
from dataclasses import dataclass, field
from typing import Any


class WorkflowParseError(ValueError):
    def __init__(self, line_number: int, message: str):
        super().__init__(f"Line {line_number}: {message}")
        self.line_number = line_number


@dataclass
class CommandCall:
    line: int
    name: str
    args: list[Any] = field(default_factory=list)
    kwargs: dict[str, Any] = field(default_factory=dict)


@dataclass
class Step:
    line: int


@dataclass
class LoopStep(Step):
    body: list[Step]
    max_iterations: int = 0  # 0 = infinite


@dataclass
class ScanStep(Step):
    body: list[Step]


@dataclass
class IfStep(Step):
    condition: CommandCall
    negated: bool
    body: list[Step]


@dataclass
class BreakStep(Step):
    pass


@dataclass
class ContinueStep(Step):
    pass


@dataclass
class CommandStep(Step):
    command: CommandCall


ALLOWED_CONDITIONS = {
    "exists",
    "not_exists",
    "ai_check",
    "ai_not_check",
    "has_badge",
    "not_has_badge",
    "daily_done",
    "not_daily_done",
    "prev_ok",
    "not_prev_ok",
    "is_screen",
    "not_is_screen",
    "var_true",
    "not_var_true",
}

LOOP_COUNT_RE = re.compile(
    r"^(?:loop|repeat)\s*\(\s*(?:count\s*=\s*)?(\d+)\s*\)\s*:$",
    re.IGNORECASE,
)


def _strip_comment(line: str) -> str:
    quote = ""
    escaped = False
    for i, ch in enumerate(line):
        if escaped:
            escaped = False
            continue
        if ch == "\\":
            escaped = True
            continue
        if quote:
            if ch == quote:
                quote = ""
            continue
        if ch in ("'", '"'):
            quote = ch
            continue
        if ch == "#":
            return line[:i]
    return line


def _eval_ast_value(node: ast.AST, line_number: int) -> Any:
    if isinstance(node, ast.Constant):
        return node.value
    if isinstance(node, ast.UnaryOp) and isinstance(node.op, (ast.UAdd, ast.USub)):
        val = _eval_ast_value(node.operand, line_number)
        if not isinstance(val, (int, float)):
            raise WorkflowParseError(line_number, "Unary +/- only allowed on numbers")
        return -val if isinstance(node.op, ast.USub) else val
    if isinstance(node, (ast.Tuple, ast.List)):
        return tuple(_eval_ast_value(e, line_number) for e in node.elts)
    if isinstance(node, ast.Name):
        low = node.id.lower()
        if low == "true":
            return True
        if low == "false":
            return False
        if low == "none":
            return None
        return node.id  # identifiers like auto, full, weakest
    raise WorkflowParseError(line_number, f"Unsupported expression in DSL: {ast.dump(node)}")


def _parse_call(expr: str, line_number: int) -> CommandCall:
    try:
        tree = ast.parse(expr, mode="eval")
    except SyntaxError as exc:
        raise WorkflowParseError(line_number, f"Invalid call syntax: {expr!r} ({exc.msg})") from exc

    if not isinstance(tree.body, ast.Call) or not isinstance(tree.body.func, ast.Name):
        raise WorkflowParseError(line_number, f"Expected function call, got: {expr!r}")

    call = tree.body
    args = [_eval_ast_value(a, line_number) for a in call.args]
    kwargs: dict[str, Any] = {}
    for kw in call.keywords:
        if kw.arg is None:
            raise WorkflowParseError(line_number, "**kwargs unpacking is not supported")
        kwargs[kw.arg.lower()] = _eval_ast_value(kw.value, line_number)

    return CommandCall(line=line_number, name=call.func.id.lower(), args=args, kwargs=kwargs)


def parse_workflow(script: str) -> list[Step]:
    raw_lines = (script or "").lstrip("\ufeff").replace("\r\n", "\n").replace("\r", "\n").split("\n")
    source_lines: list[tuple[int, int, str]] = []
    for idx, raw in enumerate(raw_lines, start=1):
        cleaned = _strip_comment(raw).rstrip()
        if not cleaned.strip():
            continue
        indent = 0
        for ch in cleaned:
            if ch == " ":
                indent += 1
            elif ch == "\t":
                indent += 4
            else:
                break
        source_lines.append((idx, indent, cleaned.lstrip()))

    pos = 0

    def parse_block(expected_indent: int) -> list[Step]:
        nonlocal pos
        steps: list[Step] = []
        while pos < len(source_lines):
            line_no, indent, text = source_lines[pos]
            if indent < expected_indent:
                break
            if indent > expected_indent:
                raise WorkflowParseError(line_no, "Unexpected indentation")

            low = text.lower()
            if low in ("loop:", "while true:"):
                pos += 1
                steps.append(LoopStep(line=line_no, body=parse_child_block(line_no, indent), max_iterations=0))
                continue

            m_loop = LOOP_COUNT_RE.match(text)
            if m_loop:
                count = int(m_loop.group(1))
                pos += 1
                steps.append(LoopStep(line=line_no, body=parse_child_block(line_no, indent), max_iterations=count))
                continue

            if low == "scan:":
                pos += 1
                steps.append(ScanStep(line=line_no, body=parse_child_block(line_no, indent)))
                continue

            if low.startswith("if ") and text.endswith(":"):
                cond_expr = text[3:-1].strip()
                negated = False
                if cond_expr.lower().startswith("not "):
                    negated = True
                    cond_expr = cond_expr[4:].strip()
                cond_call = _parse_call(cond_expr, line_no)
                if cond_call.name not in ALLOWED_CONDITIONS:
                    raise WorkflowParseError(line_no, f"Unsupported if condition: {cond_call.name}")
                # Normalize not_* helpers into canonical condition + negated flag
                if cond_call.name.startswith("not_"):
                    cond_call.name = cond_call.name[4:]
                    negated = not negated
                elif cond_call.name == "ai_not_check":
                    cond_call.name = "ai_check"
                    negated = not negated
                pos += 1
                steps.append(
                    IfStep(
                        line=line_no,
                        condition=cond_call,
                        negated=negated,
                        body=parse_child_block(line_no, indent),
                    )
                )
                continue

            if low == "break":
                pos += 1
                steps.append(BreakStep(line=line_no))
                continue

            if low == "continue":
                pos += 1
                steps.append(ContinueStep(line=line_no))
                continue

            pos += 1
            steps.append(CommandStep(line=line_no, command=_parse_call(text, line_no)))

        return steps

    def parse_child_block(parent_line: int, parent_indent: int) -> list[Step]:
        if pos >= len(source_lines) or source_lines[pos][1] <= parent_indent:
            raise WorkflowParseError(parent_line, "Expected an indented block")
        return parse_block(source_lines[pos][1])

    return parse_block(0)
