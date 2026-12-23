"""assets/src/*.html 생성기. 사용: python3 assets/src/build.py
문구는 content.py, 토큰은 tokens.css, 부품은 components.css. html에는 script·외부 링크가 없다."""
import html as _h
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
from icons import *  # noqa: E402,F403
import icons as I  # noqa: E402
from content import HOW, ARCH, SET, GL, H_, B_  # noqa: E402

E = lambda s: _h.escape(s, quote=False)

BB.update({
    "person": (0, 8, 92, 108), "signal": (0, 0, 106, 72), "terminal_small": (0, 0, 80, 68),
    "robo": (0, -1, 52, 46), "worker_sleep": (0, 0, 88, 80),
})

FR = {
    "doc": lambda: doc(0, 0, 1), "db": lambda: db(0, 0, 1), "shield": lambda: shield(0, 0, 1),
    "upload": lambda: upload(0, 0, 1), "padlock": lambda: padlock(0, 0, 1),
    "leader": lambda: bot(0, 0, 1, crown=True), "worker": lambda: bot(0, 0, 1),
    "worker_sleep": lambda: bot(0, 0, 1, sleep=True), "check": lambda: check_mark(0, 0, 1),
    "chatmail": lambda: chatmail(0, 0, 1), "ticket": lambda: ticket(0, 0, 1), "tray": lambda: tray(0, 0, 1),
    "envcheck": lambda: envelope(0, 0, 1, True), "envelope": lambda: envelope(0, 0, 1), "chat": lambda: chat(0, 0, 1),
    "terminal": lambda: terminal(0, 0, 1), "screen": lambda: screen(0, 0, 1), "clock": lambda: clock(0, 0, 1),
    "cloud": lambda: cloud(0, 0, 1), "globe": lambda: globe(0, 0, 1), "terminal_small": lambda: terminal_small(0, 0, 1),
    "person": lambda: person(0, 0, 1), "signal": lambda: bell(0, 0, 1), "robo": lambda: robo_icon(0, 0, 1, ICE),
}


def ico(key, cls=""):
    cx, cy, w, h = BB[key]
    vb = f"{cx - w / 2 - 6:g} {cy - h / 2 - 6:g} {w + 12:g} {h + 12:g}"
    return f'<span class="icon-box {cls}"><svg viewBox="{vb}" aria-hidden="true">{FR[key]()}</svg></span>'


def mark_box(cls="mark"):
    return f'<span class="icon-box {cls}"><svg viewBox="0 0 1024 1024" aria-hidden="true">{I._ICON_BODY}</svg></span>'


def page(lang, title, head, body):
    return (
        f'<!doctype html>\n<html lang="{lang}">\n<head>\n<meta charset="utf-8">\n<title>{E(title)}</title>\n'
        '<link rel="stylesheet" href="tokens.css">\n<link rel="stylesheet" href="components.css">\n</head>\n<body>\n'
        f'<svg class="defs" aria-hidden="true"><defs>{I._ICON_DEFS}</defs></svg>\n'
        f'<main class="page">\n{head}\n{body}\n</main>\n</body>\n</html>\n'
    )


def head(title, sub, legend=""):
    lg = f'<div class="legend">{legend}</div>' if legend else ""
    return f'<header class="head">{mark_box()}<div><h1>{E(title)}</h1><p class="sub">{E(sub)}</p></div>{lg}</header>'


def num(n, cls=""):
    return f'<span class="num {cls}">{n}</span>'


def b_human(label):
    return f'<span class="badge human"><span class="dot"></span>{E(label)}</span>'


def b_agent(label):
    return f'<span class="badge agent">{ico("robo")}{E(label)}</span>'


# ---------------- how it works ----------------
def how(L):
    hop1 = (
        f'<div class="hop"><div class="hop-label">{num(1, "sm")}{ico("ticket", "md")}<span>{E(L["ticket"])}</span></div>'
        '<div class="arrow"></div><div class="arrow back dashed"></div>'
        f'<div class="hop-label">{num(6, "sm")}{ico("envelope", "md")}<span>{E(L["result"])}</span></div></div>'
    )
    hop2 = (
        f'<div class="hop reach"><div class="hop-label">{num(2, "sm")}{ico("ticket", "md")}<span>{E(L["ticket"])}</span></div>'
        '<div class="arrow"></div><div class="arrow back dashed"></div>'
        f'<div class="hop-label">{num("", "sm ghost")}{ico("envelope", "md")}<span>{E(L["result"])}</span></div></div>'
    )
    flow = (
        f'<div class="flow"><div class="actor">{ico("person", "lg")}<span>{E(L["human"])}</span></div>{hop1}'
        f'<div class="actor">{ico("leader", "lg")}<span>{E(L["leader"])}</span></div>{hop2}</div>'
    )
    rows = [(3, "tray", L["p3"]), (4, "ticket", L["p4"]), (5, "envcheck", L["p5"])]
    steps = "".join(f'<li>{ico(k)}{num(n)}<span>{E(tx)}</span></li>' for n, k, tx in rows)
    workers = (
        f'<article class="card strong"><div class="head-row"><h2>{E(L["workers"])}</h2><span class="pair">{ico("worker", "md")}{ico("worker", "md")}</span></div>'
        f'<ol class="steps">{steps}</ol></article>'
    )
    legend = "".join(f'<li>{num(i + 1)}<span>{E(s)}</span></li>' for i, s in enumerate(L["legend"]))
    leg = f'<article class="card"><ol class="legend-list">{legend}</ol></article>'
    wake = (
        f'<article class="card"><h2>{E(L["wake"])}</h2><p class="sub">{E(L["wakesub"])}</p><div class="wake-row">'
        f'<div class="wake-actor"><div class="zz">z z Z</div>{ico("worker_sleep", "lg")}<span>{E(L["zzz"])}</span></div>'
        '<div class="arrow fixed"></div>'
        f'<div class="pills"><span class="pill">{ico("envelope")}{E(L["mail"])}</span><span class="pill">{ico("signal")}{E(L["hook"])}</span></div>'
        '<div class="arrow fixed"></div>'
        f'<div class="wake-actor"><div class="zz"></div>{ico("worker", "lg")}<span>{E(L["up"])}</span></div>'
        '</div></article>'
    )
    return page("ko" if L is HOW["ko"] else "en", L["alt"], head(L["title"], L["sub"]), f'<section class="two">{flow}{workers}{leg}{wake}</section>')


# ---------------- architecture ----------------
def arch(L):
    chips = [(2, L["slack"], "chat"), (3, L["cli"], "terminal"), (4, L["app"], "screen")]
    o = f'<div class="col-h" style="grid-column:1;grid-row:1">{E(L["left"])}</div><div class="col-h" style="grid-column:9;grid-row:1">{E(L["right"])}</div>'
    o += '<div class="cloud"></div>'
    o += f'<div class="cloud-h">{ico("cloud", "md")}<span>{E(L["mine"])}</span></div>'
    o += f'<div class="cron"><div class="cron-t">{ico("clock", "md")}<span>{E(L["cron"][0])}<small>{E(L["cron"][1])}</small></span></div><div class="arrow down"></div></div>'
    for r, (a, b), k in chips:
        o += f'<div class="card chip" style="grid-column:1;grid-row:{r}">{ico(k, "md")}<div><span class="t1">{E(a)}</span><span class="t2">{E(b)}</span></div></div>'
    rights = [(2, L["mcp"]), (3, L["rest"]), (4, L["get"])]
    for r, (a, b) in rights:
        o += f'<div class="card chip r" style="grid-column:9;grid-row:{r}"><span class="t1">{E(a)}</span><span class="t2">{E(b)}</span></div>'
        o += f'<div class="arrow back a" style="grid-column:7 / 9;grid-row:{r}"></div>'
    o += f'<div class="card gate">{ico("shield")}<span class="t1">{E(L["access"][0])}</span><span class="t2">{E(L["access"][1])}</span></div>'
    o += f'<div class="card strong worker">{mark_box("xl")}<span class="t1 big">{E(L["worker"][0] + " " + L["worker"][1])}</span><span class="t2">{E(L["workersub"])}</span></div>'
    o += '<div class="arrow a" style="grid-column:2 / 6;grid-row:2"></div>'
    o += f'<span class="pill sm lp" style="grid-column:3;grid-row:2">{E(L["l_slack"])}</span>'
    for r, key in ((3, "l_cli"), (4, "l_app")):
        o += f'<div class="arrow a" style="grid-column:2 / 4;grid-row:{r}"></div><div class="arrow a" style="grid-column:5;grid-row:{r}"></div>'
        o += f'<span class="pill sm lp" style="grid-column:3;grid-row:{r}">{E(L[key])}</span>'
    o += f'<span class="pill sm rp" style="grid-column:7;grid-row:3">{E(L["tok"])}</span>'
    o += f'<div class="d1"><div class="arrow down"></div><div class="d1-box">{ico("db", "md")}<span>{E(L["d1"][0])}<small>{E(L["d1"][1])}</small></span></div></div>'
    o += '<p class="note">' + " ".join(f'<span>{E(s)}</span>' for s in L["note"]) + "</p>"
    return page("ko" if L is ARCH["ko"] else "en", L["alt"], head(L["title"], L["sub"]), f'<section class="arch">{o}</section>')


# ---------------- setup steps ----------------
STEP_KEYS = ["doc", "db", "shield", "upload", "padlock", "leader", "chatmail", "check"]


def setup(L):
    legend = b_human(L["human"]) + b_agent(L["bot"])
    prep_keys = ["terminal_small", "cloud", "globe", "doc"]
    items = "".join(f'<span class="item">{ico(k, "md")}<span>{E(s)}</span></span>' for k, s in zip(prep_keys, L["p"]))
    prep = f'<article class="card prep"><h2>{E(L["prep"])}</h2>{items}</article>'
    cards = ""
    for i, (name, lines, kinds) in enumerate(L["steps"]):
        optional = i == 6
        bs = "".join(b_human(L["human_s"]) if k == H_ else b_agent(L["bot_s"]) for k in kinds)
        pill = f'<span class="pill opt-pill">{E(L["opt"])}</span>' if optional else ""
        cards += (
            f'<article class="card{" opt" if optional else ""}"><div class="step-top">{num(i + 1)}{ico(STEP_KEYS[i])}</div>'
            f'<h3>{E(name)}</h3><p class="sub"><span class="line">{E(lines[0])}</span><span class="line">{E(lines[1])}</span></p>'
            f'<div class="badges">{bs}</div>{pill}</article>'
        )
    return page("ko" if L is SET["ko"] else "en", L["alt"], head(L["title"], L["sub"], legend), f'{prep}<section class="cards4">{cards}</section>')


# ---------------- glossary ----------------
ART = ["leader", "worker", "ticket", "tray", None, "envcheck", "chat"]


def gloss(L):
    cards = ""
    for i, (name, code, lines) in enumerate(L["items"]):
        if ART[i]:
            art = ico(ART[i], "xl")
        else:
            art = (
                f'<div class="wake-art"><div class="col"><span class="zz">z z</span>{ico("worker_sleep", "lg")}</div>{ico("signal", "lg")}</div>'
            )
        cards += (
            f'<article class="card"><div class="art">{art}</div><div class="term-head"><h3>{E(name)}</h3><span class="code">{E(code)}</span></div>'
            f'<p class="sub"><span class="line">{E(lines[0])}</span><span class="line">{E(lines[1])}</span></p></article>'
        )
    tag = L["tag"]
    cards += (
        f'<article class="card hero"><div class="art">{mark_box("xl")}</div><div class="term-head"><h3>{E(tag[0])}</h3></div>'
        f'<p class="sub"><span class="line">{E(tag[1])}</span><span class="line">{E(tag[2])}</span></p></article>'
    )
    return page("ko" if L is GL["ko"] else "en", L["alt"], head(L["title"], L["sub"]), f'<section class="cards4">{cards}</section>')


if __name__ == "__main__":
    for name, fn, data in (("how-it-works", how, HOW), ("architecture", arch, ARCH), ("setup-steps", setup, SET), ("glossary", gloss, GL)):
        for lang, sfx in (("ko", ""), ("en", ".en")):
            with open(os.path.join(HERE, f"{name}{sfx}.html"), "w", encoding="utf-8") as f:
                f.write(fn(data[lang]))
    print("ok")
