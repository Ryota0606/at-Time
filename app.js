/*
 * at Time（体感時計）
 * 時刻は出さずに「今、時間を早く／遅く感じていそうです」とひとことだけ返す。
 *
 * 判定のしくみ（ルールベース）
 *   1. 前回アプリを開いてからの間隔
 *        いつもより長く開いていない → 何かに夢中だった → 「早く」寄り
 *   2. 直近1時間に開いた回数
 *        何度も開いている → 時間を気にしている（退屈・待っている） → 「遅く」寄り
 *   3. 1日1回の「合ってる？」の答え
 *        「ちがう」と言われたら、次から逆の判定が出やすくなるよう補正値（bias）をずらす
 *
 * データはすべて端末の localStorage に保存し、外には送らない。
 */

const STORAGE_KEY = "taikan-dokei-v1";
const MINUTE = 60 * 1000;

const DEFAULT_GAP_MIN = 60;    // 記録が少ないときの「いつもの間隔」
const MAX_OPENS = 200;         // 保存しておく起動記録の数
const RECENT_WINDOW_MIN = 60;  // 「直近」とみなす時間
const SAME_VISIT_MIN = 1;      // 1分以内の再表示は同じ起動として数えない
const BIAS_STEP = 0.5;
const BIAS_LIMIT = 2;

// ---------- 保存と読み込み ----------

function load() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw) return { ...emptyData(), ...JSON.parse(raw) };
  } catch (e) {
    console.warn("読み込みに失敗しました", e);
  }
  return emptyData();
}

function save(data) {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(data));
  } catch (e) {
    console.warn("保存に失敗しました", e);
  }
}

function emptyData() {
  return {
    opens: [],          // アプリを開いた時刻（ミリ秒）
    bias: 0,            // 「合ってる？」の答えで動く補正値
    lastCheckDate: "",  // 最後に「合ってる？」を聞いた日
    lastShown: "slow",  // 最後に表示した判定
    feedback: [],       // { date, shown, correct }
  };
}

// ---------- 判定 ----------

const clamp = (v, min, max) => Math.min(max, Math.max(min, v));

function median(values) {
  if (values.length === 0) return null;
  const s = [...values].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

/** 過去の起動間隔から「いつもの間隔（分）」を出す */
function typicalGapMin(opens) {
  const gaps = [];
  for (let i = 1; i < opens.length; i++) {
    gaps.push((opens[i] - opens[i - 1]) / MINUTE);
  }
  const m = median(gaps.slice(-20));
  return clamp(m ?? DEFAULT_GAP_MIN, 5, 240);
}

/**
 * now の時点での判定を返す。
 * opens には now より前の起動記録だけを渡す。
 */
function judge(opens, bias, now) {
  const last = opens[opens.length - 1];

  // 初めて開いたとき
  if (last === undefined) {
    return { state: bias > 0 ? "fast" : "slow", score: bias, detail: "初回" };
  }

  const gapMin = (now - last) / MINUTE;
  const typical = typicalGapMin(opens);
  // いつもの2倍あいていれば +1、半分なら -1
  const gapScore = clamp(Math.log2(Math.max(gapMin, 0.5) / typical), -2, 2);

  const recent = opens.filter((t) => now - t <= RECENT_WINDOW_MIN * MINUTE).length;
  const freqScore = Math.min(recent, 4) * 0.5;

  const score = gapScore - freqScore + bias;
  return {
    state: score > 0 ? "fast" : "slow",
    score,
    detail:
      `前回から ${gapMin.toFixed(0)}分 / いつも ${typical.toFixed(0)}分 → ${gapScore.toFixed(2)}\n` +
      `直近1時間に ${recent}回 → -${freqScore.toFixed(2)}\n` +
      `補正 ${bias >= 0 ? "+" : ""}${bias.toFixed(2)}  合計 ${score.toFixed(2)}`,
  };
}

// ---------- 画面 ----------

const $ = (id) => document.getElementById(id);
const LABEL = { fast: "早く", slow: "遅く" };

function render(state) {
  document.body.dataset.state = state;
  $("widget").dataset.state = state;
  $("feeling").textContent = LABEL[state];
  $("feeling-check").textContent = LABEL[state];
}

// ---------- アプリを開く・閉じるアニメーション（iPhone風） ----------
// 押したウィジェットやアイコンの場所から画面が広がり、閉じるときはそこへ縮む。

const reduceMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
const EASE = "cubic-bezier(0.2, 0.85, 0.25, 1)";
let origin = null;      // どこから開いたか（ウィジェット or アイコン）
let animating = false;

/** 押した場所を、確認画面の上での切り抜き（clip-path）に直す */
function clipFrom(el) {
  const screen = $("check").getBoundingClientRect();
  const r = el.getBoundingClientRect();
  const radius = parseFloat(getComputedStyle(el).borderTopLeftRadius) || 16;
  const top = r.top - screen.top;
  const left = r.left - screen.left;
  const right = screen.right - r.right;
  const bottom = screen.bottom - r.bottom;
  return `inset(${top}px ${right}px ${bottom}px ${left}px round ${radius}px)`;
}
const FULL = "inset(0px 0px 0px 0px round 0px)";

function openApp(fromEl) {
  if (animating || !$("check").hidden) return;
  origin = fromEl || $("widget");
  $("check").hidden = false;
  document.body.dataset.screen = "check";
  if (reduceMotion) return;

  animating = true;
  const anim = $("check").animate(
    [{ clipPath: clipFrom(origin) }, { clipPath: FULL }],
    { duration: 480, easing: EASE }
  );
  // 中身は少し遅れて、拡大しながら出てくる
  $("check-body").animate(
    [
      { opacity: 0, transform: "scale(0.9)" },
      { opacity: 0, transform: "scale(0.9)", offset: 0.25 },
      { opacity: 1, transform: "none" },
    ],
    { duration: 480, easing: EASE }
  );
  // 後ろのホーム画面は少し奥に沈む
  $("home").animate(
    [{ transform: "none", filter: "none" }, { transform: "scale(0.94)", filter: "blur(2px)" }],
    { duration: 480, easing: EASE }
  );
  anim.onfinish = () => (animating = false);
}

function closeApp() {
  if (animating || $("check").hidden) return;
  const done = () => {
    $("check").hidden = true;
    document.body.dataset.screen = "home";
    animating = false;
  };
  if (reduceMotion || !origin) return done();

  animating = true;
  const anim = $("check").animate(
    [{ clipPath: FULL }, { clipPath: clipFrom(origin) }],
    { duration: 400, easing: EASE, fill: "forwards" }
  );
  $("check-body").animate(
    [{ opacity: 1, transform: "none" }, { opacity: 0, transform: "scale(0.9)", offset: 0.6 }, { opacity: 0, transform: "scale(0.9)" }],
    { duration: 400, easing: EASE, fill: "forwards" }
  );
  $("home").animate(
    [{ transform: "scale(0.94)", filter: "blur(2px)" }, { transform: "none", filter: "none" }],
    { duration: 400, easing: EASE }
  );
  anim.onfinish = () => {
    done();
    $("check").getAnimations().forEach((a) => a.cancel());
    $("check-body").getAnimations().forEach((a) => a.cancel());
  };
}

function todayString(now = new Date()) {
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, "0");
  const d = String(now.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

function showCheck(fromEl) {
  $("question").hidden = false;
  $("thanks").hidden = true;
  openApp(fromEl);
}

function answer(correct) {
  const data = load();
  if (!correct) {
    // 「早く」と出してちがう → 次は遅く出やすく（biasを下げる）。逆も同じ。
    const dir = data.lastShown === "fast" ? -1 : 1;
    data.bias = clamp(data.bias + dir * BIAS_STEP, -BIAS_LIMIT, BIAS_LIMIT);
  }
  data.feedback.push({ date: todayString(), shown: data.lastShown, correct });
  data.feedback = data.feedback.slice(-60);
  data.lastCheckDate = todayString();
  save(data);

  $("question").hidden = true;
  $("thanks").hidden = false;
  setTimeout(closeApp, 2500);
  log(`答え: ${correct ? "合ってる" : "ちがう"} / 補正 ${data.bias.toFixed(2)}`);
}

// ---------- 起動のたびに判定 ----------

function onOpen() {
  const data = load();
  const now = Date.now();
  const last = data.opens[data.opens.length - 1];

  // 1分以内の再表示は、前回の判定をそのまま出す
  if (last !== undefined && now - last < SAME_VISIT_MIN * MINUTE) {
    render(data.lastShown);
    return;
  }

  const result = judge(data.opens, data.bias, now);
  data.opens = [...data.opens, now].slice(-MAX_OPENS);
  data.lastShown = result.state;
  save(data);

  render(result.state);
  log(result.detail);

  // 1日1回だけ確認を出す（初回起動と発表デモでは自動では聞かない）
  if (!isDemo && data.lastCheckDate !== todayString() && data.opens.length > 1) {
    setTimeout(() => showCheck($("widget")), 3000);
  }
}

// ---------- 発表用デモ（URLに ?demo を付ける） ----------

// 最終発表（12/11）用に、デモパネルを常に出す。発表後は false に戻す。
const ALWAYS_DEMO = true;

// ?demo でも #demo でもデモパネルを出す
const isDemo =
  ALWAYS_DEMO ||
  new URLSearchParams(location.search).has("demo") ||
  location.hash === "#demo";

function log(text) {
  if (!isDemo) return;
  $("demo-log").textContent = text;
}

function setupDemo() {
  if (!isDemo) return;
  $("demo").hidden = false;
  document.body.classList.add("is-demo");
  $("demo").addEventListener("click", (e) => {
    const action = e.target.dataset.demo;
    if (!action) return;
    if (action === "fast" || action === "slow") {
      const data = load();
      data.lastShown = action;
      save(data);
      render(action);
      log(`デモ: ${LABEL[action]}を表示`);
    } else if (action === "reset") {
      localStorage.removeItem(STORAGE_KEY);
      render("slow");
      log("記録を消しました");
    }
  });
}

// ---------- はじめに ----------

// ウィジェットのどこを押してもアプリが開く（iPhoneのウィジェットと同じ）
$("widget").addEventListener("click", () => showCheck($("widget")));
$("open-app").addEventListener("click", () => showCheck($("open-app").querySelector(".ico")));
$("back").addEventListener("click", closeApp);
$("btn-yes").addEventListener("click", () => answer(true));
$("btn-no").addEventListener("click", () => answer(false));

document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible") onOpen();
});

// ホーム画面のカレンダーアイコンに今日の曜日と日付を出す
function setCalendarIcon() {
  const d = new Date();
  $("cal-day").textContent = "日月火水木金土"[d.getDay()];
  $("cal-num").textContent = d.getDate();
}
setCalendarIcon();

// PCで見せるときのiPhone枠のステータスバー（ウィジェット自体には時刻を出さない）
function tickStatusClock() {
  const d = new Date();
  $("sb-time").textContent = `${d.getHours()}:${String(d.getMinutes()).padStart(2, "0")}`;
}
tickStatusClock();
setInterval(tickStatusClock, 10 * 1000);

setupDemo();
onOpen();

if ("serviceWorker" in navigator) {
  navigator.serviceWorker.register("sw.js").catch(() => {});
}
