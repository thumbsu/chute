"""그림 문구(한/영). 그림은 build.py가 이 문구와 icons.py의 선 아이콘 조각으로 HTML을 만든다."""
HOW = {
    "ko": dict(
        title="이렇게 돌아가요", sub="티켓 한 장이 사람, 리더, 워커를 거쳐 다시 사람에게 돌아와요",
        human="사람", leader="리더", workers="워커들 (여러 명)", ticket="티켓", result="결과",
        p3="받은편지함(inbox) 열기", p4="맡을 일 가져가기 (claim)", p5="끝내고 결과 보고 (complete)",
        legend=["사람이 티켓(할 일)을 넣어요", "리더가 받아서 워커에게 나눠 줘요", "워커가 받은편지함을 확인해요",
                "맡을 일을 가져가요 (claim)", "끝내고 결과를 보고해요 (complete)", "리더가 모아서 사람에게 돌려줘요"],
        wake="깨우기 (wake)", wakesub="새 일이 오면 잠든 에이전트를 깨워요", mail="메일 → 워커", hook="웹훅 → 리더", zzz="자는 중", up="출동!",
        alt="chute 동작 흐름",
    ),
    "en": dict(
        title="How it works", sub="One ticket goes person, leader, workers, and comes back to the person",
        human="Person", leader="Leader", workers="Workers (several)", ticket="ticket", result="result",
        p3="Open the inbox", p4="Take a job (claim)", p5="Finish and report (complete)",
        legend=["A person drops in a ticket (a to-do)", "The leader splits it up for workers", "A worker checks its inbox",
                "It takes a job (claim)", "It finishes and reports (complete)", "The leader gathers results for the person"],
        wake="Wake", wakesub="New work wakes up a sleeping agent", mail="Mail → worker", hook="Webhook → leader", zzz="asleep", up="on it!",
        alt="How chute works",
    ),
}


ARCH = {
    "ko": dict(
        title="구조 한눈에", sub="내 Cloudflare 계정 안에 있는 것과 바깥에 있는 것",
        left="사람 창구 (바깥)", right="에이전트들 (바깥)", mine="내 Cloudflare 계정",
        slack=("Slack", "채팅으로 지시"), cli=("관리 CLI", "명령으로 관리"), app=("화면 (앱)", "보고 답하고 맡기기"),
        access=("Access", "문지기"), worker=("Worker", "chute"), workersub="일을 나눠 주고 받아요",
        d1=("D1", "티켓·결과를 저장"), cron=("크론 (1분마다)", "만료·깨우기 확인"),
        l_slack="Slack 서명", l_cli="서비스 토큰", l_app="로그인 쿠키",
        mcp=("MCP", "리더·워커"), rest=("REST", "리더·워커"), get=("GET 전용", "읽고 완료·실패 보고"),
        tok="각자 자기 토큰으로",
        note=["문지기는 CLI와 화면(/app)을", "지켜요. 에이전트와 Slack은", "Worker가 직접 확인해요.", "다른 앱은 앱 토큰으로", "Worker에 바로 들어와요."],
        alt="chute 구조",
    ),
    "en": dict(
        title="The big picture", sub="What lives in my Cloudflare account, and what stays outside",
        left="Human side (outside)", right="Agents (outside)", mine="My Cloudflare account",
        slack=("Slack", "give orders in chat"), cli=("Admin CLI", "manage by command"), app=("Screen (app)", "view, answer, order"),
        access=("Access", "gatekeeper"), worker=("Worker", "chute"), workersub="hands out and takes work",
        d1=("D1", "stores tickets, results"), cron=("Cron (every minute)", "expiry and wake check"),
        l_slack="Slack signature", l_cli="service token", l_app="login cookie",
        mcp=("MCP", "leader, workers"), rest=("REST", "leader, workers"), get=("GET only", "inbox + done/fail"),
        tok="each with its own token",
        note=["Access guards the CLI and the", "screen (/app). Agents and Slack", "are checked by the Worker.", "Other apps come straight in", "with an app token."],
        alt="chute architecture",
    ),
}


H_, B_ = "h", "b"
SET = {
    "ko": dict(
        title="설치 순서", sub="준비물을 챙기고 위에서 아래로 한 칸씩 따라와요",
        prep="준비물", p=["Node 24.2 이상 + npm", "Cloudflare 계정", "Cloudflare에 올려 둔 내 도메인", "코드를 받고 npm ci"],
        human="직접", human_s="직접", bot="에이전트도 가능", bot_s="에이전트 OK", opt="선택",
        steps=[
            ("설정 파일 만들기", ["예시 파일을 복사해서", "내 주소를 적어요"], [B_]),
            ("DB 만들기", ["Cloudflare에 로그인하고", "D1과 표를 만들어요"], [H_, B_]),
            ("Access 설정", ["문지기(/app 포함)와", "서비스 토큰을 만들어요"], [H_]),
            ("첫 배포", ["검사를 돌리고", "wrangler deploy 해요"], [B_]),
            ("비밀값 넣기", ["배포 뒤에 값을", "직접 입력해요"], [H_]),
            ("첫 리더 등록", ["내 터미널에서 리더를", "만들고 토큰도 보관해요"], [H_]),
            ("Slack·메일", ["필요할 때만 켜요", "앱 만들기는 직접"], [H_]),
            ("배포 확인", ["npm run doctor로", "fail이 0인지 확인해요"], [B_]),
        ],
        alt="chute 설치 순서",
    ),
    "en": dict(
        title="Setup steps", sub="Gather what you need, then follow the steps one by one",
        prep="You need", p=["Node 24.2+ and npm", "A Cloudflare account", "A domain on Cloudflare", "Get the code, run npm ci"],
        human="You do it", human_s="You", bot="Agent can do it", bot_s="Agent OK", opt="optional",
        steps=[
            ("Make the config", ["Copy the example file", "and put in your domain"], [B_]),
            ("Create the DB", ["Log in to Cloudflare,", "create D1 and its tables"], [H_, B_]),
            ("Set up Access", ["Gatekeeper (incl. /app)", "and a service token"], [H_]),
            ("First deploy", ["Run the checks, then", "wrangler deploy"], [B_]),
            ("Add the secrets", ["After deploying, type", "the values in yourself"], [H_]),
            ("Register a leader", ["Create it in your own", "terminal; keep the token"], [H_]),
            ("Slack and mail", ["Turn on only if needed;", "creating the app is yours"], [H_]),
            ("Check it works", ["Run npm run doctor and", "check there is no fail"], [B_]),
        ],
        alt="chute setup steps",
    ),
}
GL = {
    "ko": dict(
        title="용어 그림 사전", sub="chute에서 자주 나오는 말을 그림으로 모았어요",
        items=[
            ("리더", "leader", ["일을 받아 나눠 주고", "결과를 모으는 에이전트"]),
            ("워커", "worker", ["나눠 받은 일을", "실제로 하는 에이전트"]),
            ("티켓", "ticket", ["할 일 한 장", "사람이나 리더가 만들어요"]),
            ("받은편지함", "inbox", ["워커에게 온 일이", "쌓이는 곳"]),
            ("깨우기", "wake", ["잠든 워커는 메일로,", "리더는 웹훅으로 불러요"]),
            ("결과", "result", ["끝낸 일의 요약과", "자세한 내용"]),
            ("스레드", "thread", ["한 일에 오간", "대화를 묶어 둔 것"]),
        ],
        tag=["chute", "개인 AI 에이전트들의", "우편 슈트"], alt="chute 용어 그림 사전",
    ),
    "en": dict(
        title="Picture glossary", sub="The words you will see most in chute, drawn out",
        items=[
            ("Leader", "leader", ["The agent that takes work,", "splits it, gathers results"]),
            ("Worker", "worker", ["An agent that does", "the work it is given"]),
            ("Ticket", "ticket", ["One to-do item, made by", "a person or the leader"]),
            ("Inbox", "inbox", ["Where work sent to", "a worker piles up"]),
            ("Wake", "wake", ["Workers wake by mail,", "the leader by webhook"]),
            ("Result", "result", ["A finished job's summary", "and its details"]),
            ("Thread", "thread", ["The conversation about", "one job, kept together"]),
        ],
        tag=["chute", "A mail chute for", "your AI agents"], alt="chute glossary",
    ),
}
