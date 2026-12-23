"""선 아이콘 조각(SVG 문자열). build.py가 인라인 SVG로 쓴다."""
import os
import re

# ---- palette: 아이콘(차콜 + 흰 리본 + 은색/얼음 하늘색) ----
BG1 = "#0C0D10"
BG2 = "#14161A"
P1 = "#1B1D22"
P2 = "#22252B"
WHITE = "#FFFFFF"
SIL = "#A6BACB"
SIL2 = "#8996A5"
ICE = "#B7D5E8"

_ic = open(os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "chute-icon.svg"), encoding="utf-8").read()
_ic = re.sub(r"<!--.*?-->", "", _ic, flags=re.S)
_ic = re.sub(r"[ \t]+(?=\n)", "", _ic)  # 줄 끝 공백 제거
_ICON_DEFS = re.search(r"<defs>(.*?)</defs>", _ic, re.S).group(1)
_ICON_BODY = re.sub(r'\s+id="[^"]*"', "", _ic.split("</defs>")[1].replace("</svg>", ""))


def g(x, y, s, inner, rot=0):
    r = f" rotate({rot})" if rot else ""
    return f'<g transform="translate({x} {y}) scale({s}){r}">{inner}</g>'


def ln(d, c=WHITE, sw=4, fill="none", extra=""):
    return f'<path d="{d}" fill="{fill}" stroke="{c}" stroke-width="{sw}" {extra}/>'


def rr(x, y, w, h, rx=10, c=WHITE, sw=4, fill="none"):
    return f'<rect x="{x}" y="{y}" width="{w}" height="{h}" rx="{rx}" fill="{fill}" stroke="{c}" stroke-width="{sw}"/>'


def dot(x, y, r, fill=WHITE):
    return f'<circle cx="{x}" cy="{y}" r="{r}" fill="{fill}"/>'


# ---------- 단순한 선 아이콘 (중심 0,0) ----------
def bot(x, y, s=1.0, crown=False, sleep=False, extra=""):
    """리더 = 큰 원 + 작은 삼각 왕관 표식, 워커 = 작은 원 셋(자는 중이면 점선 은색)."""
    o = ""
    if crown:
        o += f'<circle cx="0" cy="10" r="36" fill="none" stroke="{WHITE}" stroke-width="5"/>'
        o += f'<path d="M-12 -36 L0 -56 L12 -36 Z" fill="{WHITE}"/>'
    else:
        for cx, cy in ((-26, 22), (26, 22), (0, -22)):
            if sleep:
                o += f'<circle cx="{cx}" cy="{cy}" r="16" fill="none" stroke="{SIL2}" stroke-width="4" stroke-dasharray="7 6"/>'
            else:
                o += f'<circle cx="{cx}" cy="{cy}" r="16" fill="none" stroke="{WHITE}" stroke-width="5"/>'
        if not sleep:
            o += dot(0, -22, 6, ICE)
    o += extra
    return g(x, y, s, o)


def person(x, y, s=1.0):
    o = f'<circle cx="0" cy="-20" r="24" fill="none" stroke="{WHITE}" stroke-width="5"/>'
    o += ln("M-44 62 A44 44 0 0 1 44 62 Z", WHITE, 5)
    return g(x, y, s, o)


def ticket(x, y, s=1.0):
    o = ln("M-34 -24 H34 V-7 A7 7 0 0 0 34 7 V24 H-34 V7 A7 7 0 0 0 -34 -7 Z", WHITE, 4)
    o += ln("M-16 -8 H16 M-16 8 H8", SIL, 4)
    return g(x, y, s, o)


def envelope(x, y, s=1.0, check=False):
    o = rr(-36, -25, 72, 50, 8, WHITE, 4)
    o += ln("M-34 -20 L0 6 L34 -20", WHITE, 4)
    if check:
        o += f'<circle cx="26" cy="20" r="16" fill="{P1}" stroke="{ICE}" stroke-width="4"/>'
        o += ln("M18 20 L24 26 L35 14", ICE, 4.5)
    return g(x, y, s, o)


def tray(x, y, s=1.0):
    """받은편지함 = 아이콘의 슬롯 모양."""
    o = ln("M-36 -14 H36 L56 24 H-56 Z", WHITE, 4.5)
    o += ln("M-22 -4 H22 L32 14 H-32 Z", SIL, 4, fill=BG1)
    o += ln("M0 -52 V-18 M-10 -30 L0 -18 L10 -30", ICE, 5)
    return g(x, y, s, o)


def bell(x, y, s=1.0):
    o = dot(0, 0, 8, WHITE)
    o += ln("M-22 -22 A32 32 0 0 0 -22 22 M22 -22 A32 32 0 0 1 22 22", ICE, 5)
    o += ln("M-38 -34 A52 52 0 0 0 -38 34 M38 -34 A52 52 0 0 1 38 34", SIL, 4)
    return g(x, y, s, o)


def clock(x, y, s=1.0):
    o = f'<circle cx="0" cy="0" r="34" fill="none" stroke="{WHITE}" stroke-width="4.5"/>'
    o += ln("M0 -20 V0 L14 10", ICE, 4.5)
    return g(x, y, s, o)


def db(x, y, s=1.0):
    o = ln("M-44 -30 V30 Q-44 48 0 48 Q44 48 44 30 V-30", WHITE, 4.5)
    o += f'<ellipse cx="0" cy="-30" rx="44" ry="16" fill="none" stroke="{WHITE}" stroke-width="4.5"/>'
    o += ln("M-44 0 Q-44 16 0 16 Q44 16 44 0", SIL, 4)
    return g(x, y, s, o)


def shield(x, y, s=1.0):
    o = ln("M0 -42 L36 -30 V6 Q36 32 0 46 Q-36 32 -36 6 V-30 Z", WHITE, 4.5)
    o += dot(0, 0, 8, ICE)
    return g(x, y, s, o)


def cloud(x, y, s=1.0):
    """계정 = 둥근 사각형 안의 작은 원."""
    o = rr(-44, -34, 88, 68, 16, WHITE, 4.5) + f'<circle cx="0" cy="0" r="14" fill="none" stroke="{ICE}" stroke-width="4.5"/>'
    return g(x, y, s, o)


def chat(x, y, s=1.0):
    o = ln("M-44 -28 H28 Q40 -28 40 -16 V12 Q40 24 28 24 H-4 L-24 42 V24 H-32 Q-44 24 -44 12 Z", WHITE, 4.5)
    o += ln("M-26 -8 H22", SIL, 4) + ln("M-26 8 H6", SIL, 4)
    return g(x, y, s, o)


def terminal(x, y, s=1.0):
    o = rr(-46, -34, 92, 68, 12, WHITE, 4.5)
    o += ln("M-30 -12 L-16 0 L-30 12", ICE, 5.5) + ln("M-4 14 H24", ICE, 5.5)
    return g(x, y, s, o)


def screen(x, y, s=1.0):
    o = rr(-48, -36, 96, 66, 10, WHITE, 4.5)
    o += ln("M-28 -14 H10", SIL, 4) + ln("M-28 2 H24", SIL, 4) + ln("M-28 18 H-2", SIL, 4)
    o += ln("M-16 44 H16 M0 30 V44", WHITE, 4.5)
    return g(x, y, s, o)


def upload(x, y, s=1.0):
    o = ln("M-40 40 L-28 16 H28 L40 40 Z", WHITE, 4.5)
    o += ln("M0 6 V-34 M-14 -20 L0 -34 L14 -20", ICE, 5.5)
    return g(x, y, s, o)


def padlock(x, y, s=1.0):
    o = rr(-26, -12, 52, 40, 8, WHITE, 4.5)
    o += ln("M-14 -12 V-26 Q-14 -40 0 -40 Q14 -40 14 -26 V-12", WHITE, 4.5)
    o += dot(0, 8, 5, ICE)
    return g(x, y, s, o)


def globe(x, y, s=1.0):
    o = f'<circle r="34" fill="none" stroke="{WHITE}" stroke-width="4.5"/>' + ln("M-34 0 H34 M0 -34 Q-22 0 0 34 Q22 0 0 -34", SIL, 4)
    return g(x, y, s, o)


def terminal_small(x, y, s=1.0):
    o = rr(-40, -34, 80, 68, 14, WHITE, 5) + ln("M-18 -14 L-2 0 L-18 14 M6 14 H24", ICE, 6)
    return g(x, y, s, o)


def doc(x, y, s=1.0):
    o = rr(-34, -30, 68, 60, 10, WHITE, 4.5) + ln("M-18 -8 H18 M-18 8 H8", SIL, 4.5)
    return g(x, y, s, o)


def check_mark(x, y, s=1.0):
    o = f'<circle r="34" fill="none" stroke="{ICE}" stroke-width="4.5"/>' + ln("M-16 2 L-5 14 L18 -12", ICE, 7)
    return g(x, y, s, o)


def robo_icon(x, y, s=1.0, c=ICE):
    o = ""
    for cx, cy in ((-14, 12), (14, 12), (0, -12)):
        o += f'<circle cx="{cx}" cy="{cy}" r="9" fill="none" stroke="{c}" stroke-width="4"/>'
    return g(x, y, s, o)


# ---------- 격자·맞춤 도우미 ----------


# 아이콘 자리 상자: (중심x, 중심y, 폭, 높이) = 아이콘 로컬 좌표에서 실제로 차지하는 범위
BB = {
    "doc": (0, 0, 68, 60), "db": (0, 1, 88, 94), "shield": (0, 2, 72, 88), "upload": (0, 3, 80, 74),
    "padlock": (0, -6, 52, 68), "leader": (0, -5, 72, 80), "worker": (0, 0, 88, 80),
    "check": (0, 0, 68, 68), "chatmail": (1, 5, 104, 82), "ticket": (0, 0, 72, 52),
    "tray": (0, -14, 112, 76), "envcheck": (3, 5, 80, 64), "chat": (-2, 7, 86, 72),
    "wake": (2, -3, 148, 78), "terminal": (0, 0, 92, 68), "screen": (0, 3, 96, 80),
    "clock": (0, 0, 68, 68), "cloud": (0, 0, 88, 68), "globe": (0, 0, 68, 68),
    "envelope": (0, 0, 72, 50),
}


def chatmail(x, y, s=1.0):
    return chat(x - 16 * s, y - 14 * s, 0.8 * s) + envelope(x + 24 * s, y + 26 * s, 0.8 * s)
