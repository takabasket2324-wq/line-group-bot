// ============================================================================
//  workdiag.mjs — お店の手作業 自動化診断（LINEの選ぶボタンで答える・決まった計算で返す）
//
//  案と決まったこと：上田さんの作業場 projects/AI工房/無料診断LINE_手作業の自動化診断_案_ハック_20261219.md
//  - Claude は使わない（決まった計算と決まった文だけ）＝1回0円
//  - 状態はインメモリ（Render再起動で消える＝簡易版として許容）。24時間で失効
//  - 盛らない：人に残る手間（2割・5割）は測った記録の無い目安。結果の文にそう書く
//  - ここは LINE にもスプシにも触らない純粋な関数だけ（試験しやすくするため）
// ============================================================================

const TTL_MS = 24 * 60 * 60 * 1000;
export const MAX_TASKS = 3; // 作業は3つまで（その他も1つと数える）
export const WORKDIAG_USER_DAILY_LIMIT = 3;

/** 選べる作業（4つ＋その他）。remain＝仕組みにしても人に残る手間の目安 */
export const TASKS = [
  {
    key: "order",
    label: "ネットの注文・申し込みの書き写し",
    form: "ネットの注文やフォームの申し込みが入ると、表に自動で1行ふえる形",
    remain: 0.2,
    remainText: "見直しの手間",
  },
  {
    key: "shift",
    label: "シフト作り・連絡",
    form: "希望休を集めて、予算に合わせたシフト案を自動で作る形（スタッフはページで確定シフトを見る）",
    remain: 0.5,
    remainText: "最後の調整と、スタッフとの話",
  },
  {
    key: "guide",
    label: "お客さんへの同じ案内",
    form: "選んだ内容や決まった言葉に合わせて、LINEで案内が自動で届く形",
    remain: 0.2,
    remainText: "決まった形に当てはまらない問い合わせ",
  },
  {
    key: "deadline",
    label: "期限・書き漏れの確認",
    form: "期限を過ぎた物や書き漏れを、決まった曜日に自動で知らせる形",
    remain: 0.2,
    remainText: "知らせを見て動くこと",
  },
];
export const OTHER = "その他";

/** 1回の時間（分）。「2時間以上」は少なめに見て120分 */
export const MINUTES = [
  { label: "5分くらい", min: 5, show: "5分" },
  { label: "15分くらい", min: 15, show: "15分" },
  { label: "30分くらい", min: 30, show: "30分" },
  { label: "1時間くらい", min: 60, show: "1時間" },
  { label: "2時間以上", min: 120, show: "2時間（2時間以上は2時間で計算）" },
];

/** 月の回数の前提（毎日＝週6日＝月26回） */
export const FREQS = [
  { label: "毎日", per: 26 },
  { label: "週に3〜4回", per: 15 },
  { label: "週に1〜2回", per: 6 },
  { label: "月に1〜2回", per: 1.5 },
];

export const MORE = "もう1つ選ぶ";
export const DONE = "これで結果を見る";
export const CONSULT_BUTTON = "相談したい";
export const MEO_BUTTON = "Googleの見え方も診断";

// ---------------------------------------------------------------------------
// 文（確かめ役に通した物。変える時は案のファイルと確かめ役も直す）
// ---------------------------------------------------------------------------
const Q1_FIRST = [
  "お店の手作業 自動化診断です（無料）。",
  "ほとんど選ぶだけで、作業1つなら4問で終わります。",
  "",
  "毎日・毎週やっている作業で、",
  "一番時間を取られているのはどれですか？",
  "（下のボタンから選んでください）",
].join("\n");
const Q1_NEXT = "ほかに時間を取られている作業はどれですか？";
const Q2 = "その作業は、1回にどれくらいかかりますか？";
const Q3 = "どれくらいの回数ですか？";
const Q4 = "ほかにも時間を取られている作業はありますか？";
const OTHER_ASK = [
  "どんな作業か、ひとことで送ってください。",
  "（例：毎晩、レジの締めを手で計算している）",
].join("\n");
const OTHER_ONLY_THANKS = [
  "受け取りました！",
  "くわしく聞いてみたい時は「相談したい」と送ってください。",
  "上田からご連絡します。",
].join("\n");
const PICK_FROM_BUTTONS = "下のボタンから選んでください🙏";
export const WORKDIAG_LIMIT_TEXT = [
  `作業の診断は1日${WORKDIAG_USER_DAILY_LIMIT}回までとさせていただいています🙏`,
  "明日また試していただくか、くわしく聞いてみたい時は「相談したい」と送ってください。",
].join("\n");

// 「診断」の後がこの言葉だけなら、店名ではなく作業の診断へ回す（関係のない店を診断しないため）
const WORK_WORDS = ["シフト", "注文", "申し込み", "申込", "案内", "期限", "書き漏れ", "作業", "手作業", "自動化"];

/** 作業の診断を始める言葉か（「診断」だけ／「診断 シフト」など） */
export function isWorkdiagStart(text) {
  const t = String(text ?? "").trim();
  if (t === "診断") return true;
  const m = t.match(/^診断[\s　]*(.+)$/);
  if (!m) return false;
  const rest = m[1].replace(/[\s　、。・,.!！?？]/g, "");
  if (!rest) return true;
  // 作業の言葉だけでできているか（例：「シフト」「シフト作り」は作業、「シフト食堂 難波」は店名として扱う）
  let r = rest;
  for (const w of [...WORK_WORDS].sort((a, b) => b.length - a.length)) r = r.split(w).join("");
  r = r.replace(/作り|連絡|確認|の/g, "");
  return r.length === 0;
}

// ---------------------------------------------------------------------------
// 状態
// ---------------------------------------------------------------------------
const states = new Map(); // userId -> state

export function newState(now = Date.now()) {
  return { step: "task", tasks: [], others: [], current: null, at: now };
}

export function startWorkdiag(userId, now = Date.now()) {
  const s = newState(now);
  states.set(userId, s);
  return s;
}

export function getWorkdiag(userId, now = Date.now()) {
  const s = states.get(userId);
  if (!s) return null;
  if (now - s.at > TTL_MS) {
    states.delete(userId);
    return null;
  }
  return s;
}

export function clearWorkdiag(userId) {
  states.delete(userId);
}

// 1人1日の回数（作業の診断はPlacesを使わないので、MEO診断の枠とは別に数える）
const daily = new Map(); // userId -> { day, count }
const jstDay = (now) => new Date(now + 9 * 3600e3).toISOString().slice(0, 10);

export function consumeWorkdiagQuota(userId, now = Date.now()) {
  const day = jstDay(now);
  const d = daily.get(userId);
  const count = d && d.day === day ? d.count : 0;
  if (count >= WORKDIAG_USER_DAILY_LIMIT) return { ok: false };
  daily.set(userId, { day, count: count + 1 });
  return { ok: true };
}

// ---------------------------------------------------------------------------
// LINEのメッセージを作る
// ---------------------------------------------------------------------------
function quick(labels) {
  return {
    items: labels.map((label) => ({
      type: "action",
      action: { type: "message", label, text: label },
    })),
  };
}

function remainingTaskLabels(state) {
  const chosen = new Set(state.tasks.map((t) => t.key));
  return TASKS.filter((t) => !chosen.has(t.key)).map((t) => t.label);
}

/** 今の段の質問（LINEのテキストメッセージ1つ） */
export function questionMessage(state, prefix = "") {
  let text, labels;
  switch (state.step) {
    case "task":
      text = state.tasks.length + state.others.length === 0 ? Q1_FIRST : Q1_NEXT;
      labels = [...remainingTaskLabels(state), OTHER];
      break;
    case "minutes":
      text = Q2;
      labels = MINUTES.map((m) => m.label);
      break;
    case "freq":
      text = Q3;
      labels = FREQS.map((f) => f.label);
      break;
    case "more":
      text = Q4;
      labels = [MORE, DONE];
      break;
    case "other":
      return { type: "text", text: (prefix ? prefix + "\n\n" : "") + OTHER_ASK };
    default:
      throw new Error(`知らない段: ${state.step}`);
  }
  return { type: "text", text: (prefix ? prefix + "\n\n" : "") + text, quickReply: quick(labels) };
}

// ---------------------------------------------------------------------------
// 計算（盛らない）
// ---------------------------------------------------------------------------
const floorHalf = (h) => Math.floor(h * 2 + 1e-9) / 2;
const fmt = (h) => (Number.isInteger(h) ? String(h) : String(h));
const round1 = (h) => Math.round(h * 10) / 10;

/** 1つの作業の計算 */
export function calcTask(t) {
  const task = TASKS.find((x) => x.key === t.key);
  const m = MINUTES.find((x) => x.min === t.minutes);
  const f = FREQS.find((x) => x.per === t.per);
  const current = (t.minutes * t.per) / 60; // 月の時間
  const savedRaw = current * (1 - task.remain);
  return { task, m, f, current, currentShow: round1(current), savedRaw, saved: floorHalf(savedRaw) };
}

/** 結果（数と文） */
export function buildResult(state) {
  const items = state.tasks.map(calcTask);
  const blocks = [];
  for (const it of items) {
    const head = [
      `【${it.task.label}】`,
      `今：1回${it.m.show} × 月${it.f.per}回 ＝ 月 約${fmt(it.currentShow)}時間`,
    ];
    if (it.saved > 0) {
      blocks.push([
        ...head,
        `仕組みにすると：月 約${fmt(it.saved)}時間へらせる見込みです`,
        `・${it.task.form}`,
        `・人に残るのは、${it.task.remainText}（今の${it.task.remain * 10}割ほど）`,
      ].join("\n"));
    } else {
      blocks.push([
        ...head,
        "この作業は今の時点で月の手間が小さいので、",
        "仕組みにするより今のままが向いています。",
      ].join("\n"));
    }
  }

  const withSaving = items.filter((it) => it.saved > 0);
  const totalSaved = floorHalf(items.reduce((a, it) => a + it.savedRaw, 0));
  const L = ["診断の結果です📋", "", blocks.join("\n\n")];
  if (withSaving.length >= 2) {
    L.push("", `合計：月 約${fmt(totalSaved)}時間へらせる見込みです`);
  }
  if (withSaving.length > 0) {
    const rs = [...new Set(withSaving.map((it) => it.task.remain))].sort();
    const remainShow = rs.length === 1 ? `${rs[0] * 10}割` : `${rs[0] * 10}〜${rs[rs.length - 1] * 10}割`;
    L.push(
      "",
      "※お答えいただいた時間と、こちらの目安",
      `（人に残る手間${remainShow}）から出した見込みです。`,
      "実際の作業を見てから、あらためてお出しします。",
    );
  }
  L.push(
    "",
    "くわしく聞いてみたい時は「相談したい」と送ってください。",
    "上田からご連絡します。",
    "",
    "お店のGoogleマップでの見え方も診断できます。",
    "下の「Googleの見え方も診断」から始められます。",
  );
  if (state.others.length) L.push("", "「その他」でいただいた作業は、上田が内容を見ます。");

  return {
    text: L.join("\n"),
    totalSaved: withSaving.length ? totalSaved : 0,
    items,
  };
}

export function resultMessage(state) {
  const r = buildResult(state);
  return { message: { type: "text", text: r.text, quickReply: quick([CONSULT_BUTTON, MEO_BUTTON]) }, result: r };
}

/** 上田さんへの知らせや名簿に残す短い要約 */
export function summarize(state) {
  const parts = state.tasks.map((t) => {
    const it = calcTask(t);
    return `${it.task.label}（1回${t.minutes}分×月${t.per}回・見込み月${fmt(it.saved)}時間）`;
  });
  for (const o of state.others) parts.push(`その他：${o}`);
  return parts.join(" ／ ");
}

// ---------------------------------------------------------------------------
// 答えを受けて次へ進める
//   戻り値：
//     { messages, done, otherText?, passThrough? }
//     passThrough=true … 作業の診断の答えではない（「相談」など）→ 呼び出し側で通常の流れへ
// ---------------------------------------------------------------------------
export function advance(state, text, now = Date.now()) {
  const t = String(text ?? "").trim();
  state.at = now;

  if (state.step === "other") {
    const said = t.slice(0, 200);
    if (!said) return { messages: [questionMessage(state)], done: false };
    state.others.push(said);
    if (state.tasks.length === 0) {
      return { messages: [{ type: "text", text: OTHER_ONLY_THANKS }], done: true, otherText: said };
    }
    const { message, result } = resultMessage(state);
    return { messages: [message], done: true, otherText: said, result };
  }

  const reask = () => {
    // 作業の診断の答えでない言葉。「相談」を含むなら診断をやめて相談の道へ渡す
    if (/相談/.test(t)) return { messages: [], done: true, passThrough: true };
    return { messages: [questionMessage(state, PICK_FROM_BUTTONS)], done: false };
  };

  switch (state.step) {
    case "task": {
      if (t === OTHER) {
        state.step = "other";
        return { messages: [questionMessage(state)], done: false };
      }
      const task = TASKS.find((x) => x.label === t);
      if (!task || state.tasks.some((x) => x.key === task.key)) return reask();
      state.current = { key: task.key };
      state.step = "minutes";
      return { messages: [questionMessage(state)], done: false };
    }
    case "minutes": {
      const m = MINUTES.find((x) => x.label === t);
      if (!m) return reask();
      state.current.minutes = m.min;
      state.step = "freq";
      return { messages: [questionMessage(state)], done: false };
    }
    case "freq": {
      const f = FREQS.find((x) => x.label === t);
      if (!f) return reask();
      state.current.per = f.per;
      state.tasks.push(state.current);
      state.current = null;
      if (state.tasks.length + state.others.length >= MAX_TASKS || remainingTaskLabels(state).length === 0) {
        const { message, result } = resultMessage(state);
        return { messages: [message], done: true, result };
      }
      state.step = "more";
      return { messages: [questionMessage(state)], done: false };
    }
    case "more": {
      if (t === MORE) {
        state.step = "task";
        return { messages: [questionMessage(state)], done: false };
      }
      if (t === DONE) {
        const { message, result } = resultMessage(state);
        return { messages: [message], done: true, result };
      }
      return reask();
    }
    default:
      return reask();
  }
}

/** 見張り用：架空の答えで結果を作る（Placesも外への送信も使わない） */
export function sampleResultMessage() {
  const s = newState();
  s.tasks.push({ key: "order", minutes: 15, per: 26 }, { key: "shift", minutes: 60, per: 6 });
  return resultMessage(s).message;
}
