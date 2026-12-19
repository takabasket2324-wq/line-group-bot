/**
 * LINE グループチャット Bot サーバー
 * 受講生のメッセージを受信し、Claude API で回答を生成してグループに返信する
 * データ管理はすべてスプレッドシートで行う
 */

import express from "express";
import { messagingApi, middleware } from "@line/bot-sdk";
import dotenv from "dotenv";
import { join, dirname } from "path";
import { generateReply, pingClaude } from "./lib/ai.mjs";
import { createSelftest, publicView } from "./lib/selftest.mjs";
import { fetchSystemPrompt, fetchKnowledge, fetchHistory, appendHistory, appendDiagnosisLead, recordConsultContact, appendWorkLead } from "./lib/sheets.mjs";
import {
  isWorkdiagStart, startWorkdiag, getWorkdiag, clearWorkdiag, advance, questionMessage,
  summarize, consumeWorkdiagQuota, sampleResultMessage, WORKDIAG_LIMIT_TEXT,
} from "./lib/workdiag.mjs";
import { menuReply, WORKDIAG_HINT } from "./lib/menu.mjs";
import { runDiagnosis } from "./lib/diagnose.mjs";
import { consumeDiagQuota, getDiagUsage, DIAG_USER_DAILY_LIMIT } from "./lib/ratelimit.mjs";
import {
  markAwaitingContact, isAwaitingContact, clearAwaitingContact,
  CONSULT_ASK_CONTACT, CONSULT_THANKS, buildAdminNotify,
} from "./lib/consult.mjs";
import {
  REFERRAL_QUESTION, REFERRAL_THANKS,
  markAwaitingReferral, isAwaitingReferral,
  parseReferralAnswer, recordReferralAnswer, getReferralStats,
} from "./lib/referral.mjs";

const PROJECT_ROOT = dirname(import.meta.url.replace("file://", ""));
dotenv.config({ path: join(PROJECT_ROOT, ".env") });

const config = {
  channelAccessToken: process.env.LINE_CHANNEL_ACCESS_TOKEN,
  channelSecret: process.env.LINE_CHANNEL_SECRET,
};

const client = new messagingApi.MessagingApiClient({
  channelAccessToken: config.channelAccessToken,
});

const app = express();

// 静的ファイル配信（友だち追加あいさつの診断案内画像など）
// LINEのimageメッセージは https の公開URLが必須のため、Render経由で配信する
app.use("/static", express.static(join(PROJECT_ROOT, "static"), { maxAge: "1d" }));

app.get("/", (req, res) => {
  res.json({ status: "ok", bot: "line-group-bot" });
});

// Render無料プランのコールドスタート対策用（GitHub Actions cron が定期ping）
app.get("/health", (req, res) => {
  res.json({ status: "ok", bot: "line-group-bot", diag: true, consult: true,
    places_key: !!process.env.GOOGLE_PLACES_API_KEY,
    admin_user: !!process.env.ADMIN_USER_ID,
    diag_usage: getDiagUsage(),
    referral: getReferralStats() });
});

// ---------------------------------------------------------------------------
// 無料診断の見張り（lib/selftest.mjs）
// /selftest を開くと、期限（20時間・落ちている間は1時間）が来ていれば本物の道を通して確かめる。
// 期限前は前の結果を返すだけ＝誰が何回開いても Places の回数は増えない。
// 外の見張りサービスが定期で開き、HTTP 500 なら上田さんのメールへ知らせる想定。
// ---------------------------------------------------------------------------
const selftest = createSelftest({
  line: client,
  runDiagnosis,
  workdiagSample: sampleResultMessage,
  readSheet: fetchSystemPrompt,
  pingClaude,
  notify: async (text) => {
    if (!process.env.ADMIN_USER_ID) throw new Error("ADMIN_USER_ID 未設定");
    await client.pushMessage({ to: process.env.ADMIN_USER_ID, messages: [{ type: "text", text }] });
  },
});

app.get("/selftest", async (req, res) => {
  try {
    const r = await selftest.run();
    res.status(r.ok ? 200 : 500).json(publicView(r));
  } catch (err) {
    console.error("[selftest route error]", err.message);
    res.status(500).json({ ok: false, error: "selftest_crashed" });
  }
});

// 起きている間は1時間ごとにも期限を見る（外の見張りが無くても、起きていれば1日1回は確かめる）
if (!process.env.SELFTEST_DISABLE_TIMER) {
  setInterval(() => {
    selftest.run().catch((err) => console.error("[selftest timer error]", err.message));
  }, 3600e3).unref();
}

app.post("/webhook", middleware(config), async (req, res) => {
  res.status(200).json({ status: "ok" });

  const events = req.body.events || [];
  for (const event of events) {
    try {
      await handleEvent(event);
    } catch (err) {
      console.error("[handleEvent error]", err.message);
    }
  }
});

// ---------------------------------------------------------------------------
// 無料GBP診断（1:1トーク用）
// ---------------------------------------------------------------------------

// 友だち追加時のあいさつ（無料GBP診断への誘導）
const FOLLOW_GREETING = [
  "友だち追加ありがとうございます！",
  "上田AI工房です⚙️",
  "",
  "🎁 ただいま「お店の手作業 自動化診断」（無料）を実施中です。",
  "毎日の手作業を選ぶだけで、",
  "・仕組みにすると、月に何時間へらせそうか",
  "・作るとしたら、どんな形になるか",
  "をお返しします。",
  "",
  "質問はほとんど選ぶだけで、",
  "作業1つなら4問、2つなら8問です（作業は3つまで）。",
  "始める時は「診断」とだけ送ってください。",
  "",
  "お店がGoogleマップでどう見えているかの診断も、",
  "「診断 ○○店」と店名を付けて送ればお返しします。",
  "※検索順位を保証するものではありません。",
].join("\n");

// 「診断」だけ送られたときの案内
const DIAG_GUIDE = [
  "無料GBP診断ですね！",
  "お店の名前を「診断 ○○店」の形で送ってください。",
  "エリア名も添えると見つかりやすいです（例：診断 ○○食堂 難波）",
].join("\n");

// 診断案内の図解画像（friends追加あいさつに添える）
// originalContentUrl/previewImageUrl とも https 必須。約500KB なので両方同じ画像でOK
// （LINE上限：original 10MB / preview 1MB）
const PUBLIC_BASE_URL =
  process.env.PUBLIC_BASE_URL || "https://line-group-bot-c7gk.onrender.com";
const FOLLOW_IMAGE_URL = `${PUBLIC_BASE_URL}/static/shindan-guide.png`;

// followあいさつ（①挨拶 ②流入元アンケート）
// ※今の案内画像（shindan-guide.png）はMEO診断の説明なので、入口を作業診断にしたのに合わせて外した。
//   作り直した画像ができたら、②の前に { type: "image", ... } を戻す（案のファイル 決まったこと6）
export function buildFollowMessages() {
  return [
    { type: "text", text: FOLLOW_GREETING },
    { type: "text", text: REFERRAL_QUESTION },
  ];
}

async function handleFollow(event) {
  console.log(`[follow] user=${event.source.userId}`);
  // 先に「アンケート回答待ち」に登録（送信が失敗しても状態は残す）
  markAwaitingReferral(event.source.userId);
  await client.replyMessage({
    replyToken: event.replyToken,
    messages: buildFollowMessages(),
  });
}

// 流入元アンケートの回答を受領（記録→軽くお礼を返すだけ）
async function handleReferralAnswer(event, userId, answerKey) {
  const { updated } = recordReferralAnswer(userId, answerKey);
  console.log(`[referral] user=${userId} answer=${answerKey}${updated ? " (上書き)" : ""}`);
  await client.replyMessage({
    replyToken: event.replyToken,
    messages: [{ type: "text", text: REFERRAL_THANKS }],
  });
}

// 「診断 ○○店」→ Places取得＋29項目採点→要約を返信
async function handleDiagnose(event, userId, text) {
  const storeName = text.trim().replace(/^診断/, "").trim();

  // 店名なし＝使い方の案内だけ（レート消費しない）
  if (!storeName) {
    await client.replyMessage({
      replyToken: event.replyToken,
      messages: [{ type: "text", text: DIAG_GUIDE }],
    });
    return;
  }

  // レートリミット（Places課金/API消費の暴走防止・data/diag-usage.json に永続化）
  //  ① 同一ユーザー1日N回 ② 全体の日次上限 ③ 全体の月次上限（lib/ratelimit.mjs）
  // 管理者（ADMIN_USER_ID）は無制限：デモ・検証で社長が止まらないように除外
  const isAdmin = !!process.env.ADMIN_USER_ID && userId === process.env.ADMIN_USER_ID;
  if (!isAdmin) {
    const quota = consumeDiagQuota(userId);
    if (!quota.ok) {
      const limitText = {
        user_daily:
          `無料診断は1日${DIAG_USER_DAILY_LIMIT}回までとさせていただいています🙏\n` +
          "明日また試していただくか、詳しい診断をご希望でしたら『相談したい』とご返信ください。",
        global_daily:
          "本日の無料診断の受付枠が埋まりました🙏\n" +
          "明日あらためてお試しいただくか、お急ぎでしたらこのLINEにそのままメッセージをください。",
        global_monthly:
          "今月の無料診断の受付枠が埋まりました🙏\n" +
          "来月あらためてお試しいただくか、お急ぎでしたらこのLINEにそのままメッセージをください。",
      }[quota.reason];
      console.log(`[diagnose limit] user=${userId} reason=${quota.reason}`);
      await client.replyMessage({
        replyToken: event.replyToken,
        messages: [{ type: "text", text: limitText }],
      });
      return;
    }
  }

  // すぐに受付返信（診断はPlaces API 2コールで数秒かかる）
  await client.replyMessage({
    replyToken: event.replyToken,
    messages: [{ type: "text", text: `「${storeName}」を診断中です…🔎\n少々お待ちください（30秒ほど）` }],
  });

  let resultText;
  let diagResult = null; // 成功時のみ入る（リード名簿用）
  try {
    diagResult = await runDiagnosis(storeName);
    resultText = `${diagResult.summary}\n\n${WORKDIAG_HINT}`;
  } catch (err) {
    console.error("[diagnose error]", err.message);
    resultText = err.message.includes("見つかりませんでした")
      ? `「${storeName}」が見つかりませんでした🙏\nエリア名を添えて、もう一度送ってみてください（例：診断 ${storeName} 難波）\n\n${WORKDIAG_HINT}`
      : "診断中にエラーが発生しました🙏 時間をおいてもう一度お試しください。";
  }

  await client.pushMessage({ to: userId, messages: [{ type: "text", text: resultText }] });
  console.log(`[diagnose reply] user=${userId} store="${storeName}"`);

  // リード記録としてスプシにも残す（失敗しても診断は成功扱い）
  const profile = await client.getProfile(userId).catch(() => null);
  const displayName = profile?.displayName || userId;
  try {
    await appendHistory(userId, `個別-${displayName}`, userId, displayName, `診断 ${storeName}`);
    await appendHistory(userId, `個別-${displayName}`, "Bot", "Bot", resultText);
  } catch (err) {
    console.error("[diagnose history error]", err.message);
  }

  // 診断リード名簿へ1行追記（診断成功時のみ。失敗しても診断は成功扱い）
  if (diagResult) {
    try {
      const { place, score, gaps } = diagResult;
      const pct = (axis) => Math.round((score.axes[axis]?.ratio ?? 0) * 100);
      await appendDiagnosisLead({
        displayName,
        userId,
        storeName,
        total: score.total,
        relevancePct: pct("relevance"),
        distancePct: pct("distance"),
        prominencePct: pct("prominence"),
        gaps,
        placeId: place.placeId,
      });
      console.log(`[diagnose lead] user=${userId} store="${storeName}" total=${score.total}%`);
    } catch (err) {
      console.error("[diagnose lead error]", err.message);
    }
  }
}

// ---------------------------------------------------------------------------
// 相談ハンドオフ（1:1トーク用）
// 「相談」を含む返信 → 連絡先を聞く → 次のメッセージを連絡先として受領
// → スプシ「診断リード」に記録 → 社長(ADMIN_USER_ID)へpush通知
// ※LINE公式の管理画面チャットは使えない（自動応答が止まる）ため、
//   社長はLINE外（電話等）で連絡する運用
// ---------------------------------------------------------------------------

// 「相談」トリガー：AIの一般回答をせず、連絡先をお願いする
async function handleConsultRequest(event, userId) {
  markAwaitingContact(userId);
  await client.replyMessage({
    replyToken: event.replyToken,
    messages: [{ type: "text", text: CONSULT_ASK_CONTACT }],
  });
  console.log(`[consult] 連絡先待ちに設定 user=${userId}`);

  // 履歴シートにも残す（失敗しても本流は成功扱い）
  try {
    const profile = await client.getProfile(userId).catch(() => null);
    const displayName = profile?.displayName || userId;
    await appendHistory(userId, `個別-${displayName}`, userId, displayName, event.message.text);
    await appendHistory(userId, `個別-${displayName}`, "Bot", "Bot", CONSULT_ASK_CONTACT);
  } catch (err) {
    console.error("[consult history error]", err.message);
  }
}

// 「連絡先待ち」ユーザーの次のメッセージ＝連絡先として受領
async function handleContactReceived(event, userId, text) {
  // 「相談したい」の言い直しは連絡先ではない → もう一度お願いする
  if (/相談/.test(text) && text.trim().length <= 12) {
    await client.replyMessage({
      replyToken: event.replyToken,
      messages: [{ type: "text", text: CONSULT_ASK_CONTACT }],
    });
    return;
  }

  clearAwaitingContact(userId);

  // ① お客さまへの受領返信（AI回答はしない）
  await client.replyMessage({
    replyToken: event.replyToken,
    messages: [{ type: "text", text: CONSULT_THANKS }],
  });
  console.log(`[consult] 連絡先を受領 user=${userId}`);

  const profile = await client.getProfile(userId).catch(() => null);
  const displayName = profile?.displayName || userId;

  // ② 診断リードシートに記録（該当行のK〜M更新／無ければ新規行）
  let leadInfo = { storeName: "", total: "" };
  try {
    leadInfo = await recordConsultContact({ userId, displayName, contactText: text });
    console.log(`[consult lead] user=${userId} existing=${leadInfo.existing}`);
  } catch (err) {
    console.error("[consult lead error]", err.message);
  }

  // ③ 社長のLINEへpush通知
  const adminId = process.env.ADMIN_USER_ID;
  if (adminId) {
    try {
      await client.pushMessage({
        to: adminId,
        messages: [{ type: "text", text: buildAdminNotify({
          displayName,
          storeName: leadInfo.storeName,
          total: leadInfo.total,
          contactText: text,
          workSummary: lastWorkSummary.get(userId),
        }) }],
      });
      console.log(`[consult notify] 社長へ通知済み user=${userId}`);
    } catch (err) {
      console.error("[consult notify error]", err.message);
    }
  } else {
    console.warn("[consult] ADMIN_USER_ID未設定のため社長通知をスキップしました");
  }

  // 履歴シートにも残す
  try {
    await appendHistory(userId, `個別-${displayName}`, userId, displayName, text);
    await appendHistory(userId, `個別-${displayName}`, "Bot", "Bot", CONSULT_THANKS);
  } catch (err) {
    console.error("[consult history error]", err.message);
  }
}

// ---------------------------------------------------------------------------
// お店の手作業 自動化診断（1:1トーク用・lib/workdiag.mjs）
// 「診断」だけ（または「診断 シフト」など作業の言葉だけ）で始まる。選ぶボタンで答える。
// ---------------------------------------------------------------------------
const lastWorkSummary = new Map(); // userId -> 要約（相談の知らせに添える・再起動で消える）

async function replyText(event, text) {
  await client.replyMessage({ replyToken: event.replyToken, messages: [{ type: "text", text }] });
}

async function handleWorkdiagStart(event, userId) {
  if (!consumeWorkdiagQuota(userId).ok) {
    console.log(`[workdiag limit] user=${userId}`);
    return replyText(event, WORKDIAG_LIMIT_TEXT);
  }
  // 連絡先待ちの人が診断を始めたら、連絡先待ちはやめる（答えが連絡先として取られないように）
  clearAwaitingContact(userId);
  const state = startWorkdiag(userId);
  await client.replyMessage({ replyToken: event.replyToken, messages: [questionMessage(state)] });
  console.log(`[workdiag] start user=${userId}`);
}

async function handleWorkdiagStep(event, userId, state, r) {
  await client.replyMessage({ replyToken: event.replyToken, messages: r.messages });
  if (!r.done) return;
  clearWorkdiag(userId);
  const summary = summarize(state);
  lastWorkSummary.set(userId, summary);
  console.log(`[workdiag] done user=${userId} tasks=${state.tasks.length} others=${state.others.length}`);

  const profile = await client.getProfile(userId).catch(() => null);
  const displayName = profile?.displayName || userId;

  // 「その他」の一言は上田さんのLINEへ（文は上田さんだけが読む）
  if (r.otherText && process.env.ADMIN_USER_ID) {
    try {
      await client.pushMessage({
        to: process.env.ADMIN_USER_ID,
        messages: [{ type: "text", text: [
          "📝作業診断の「その他」が届きました",
          `・お名前（LINE表示名）：${displayName}`,
          `・作業：${r.otherText}`,
          "・履歴：スプレッドシート「自動化診断リード」シート",
        ].join("\n") }],
      });
    } catch (err) {
      console.error("[workdiag other notify error]", err.message);
    }
  }

  // 名簿に1行（失敗しても診断は成功扱い）
  try {
    await appendWorkLead({
      displayName,
      userId,
      summary,
      totalSaved: r.result ? r.result.totalSaved : "",
      others: state.others,
    });
  } catch (err) {
    console.error("[workdiag lead error]", err.message);
  }
}

async function handleEvent(event) {
  // 友だち追加あいさつ
  if (event.type === "follow") return handleFollow(event);

  if (event.type !== "message" || event.message.type !== "text") return;

  const isGroup = event.source.type === "group";
  const isDirect = event.source.type === "user";
  if (!isGroup && !isDirect) return; // ルーム(複数人トーク)は対象外

  const userId = event.source.userId;
  const text = event.message.text;
  const mention = event.message.mention;

  // スプシの履歴シートを分ける単位: グループなら groupId、個別チャットなら userId
  const threadId = isGroup ? event.source.groupId : userId;

  console.log(`[message] ${isGroup ? "group" : "direct"}=${threadId} user=${userId} text="${text.slice(0, 50)}"`);

  // 作業の診断・メニューから届く文（1:1トークのみ）。
  // 連絡先待ちの判定より前に受ける（メニューを押した文が連絡先として取られないように）。
  // 管理者スキップより前＝上田さん自身も実機で試せる
  if (isDirect) {
    const t = text.trim();
    if (isWorkdiagStart(t)) return handleWorkdiagStart(event, userId);
    const menuText = menuReply(t);
    if (menuText) return replyText(event, menuText);
    const wd = getWorkdiag(userId);
    if (wd) {
      const r = advance(wd, t);
      if (!r.passThrough) return handleWorkdiagStep(event, userId, wd, r);
      clearWorkdiag(userId); // 「相談」などは作業の診断をやめて通常の流れへ
    }
  }

  // 無料GBP診断（1:1トークのみ）。管理者スキップより前＝社長自身も実機テストできる
  if (isDirect && /^診断/.test(text.trim())) {
    return handleDiagnose(event, userId, text);
  }

  // 相談ハンドオフ（1:1トークのみ・グループでは発動しない）
  if (isDirect) {
    // 連絡先待ちの人の次のメッセージ＝連絡先（AI回答しない）
    if (isAwaitingContact(userId)) {
      return handleContactReceived(event, userId, text);
    }
    // 「相談」を含む返信 → AIの一般回答をせず連絡先をお願いする
    if (/相談/.test(text)) {
      return handleConsultRequest(event, userId);
    }
    // 流入元アンケートの回答待ち：1〜6 or キーワードなら記録。
    // それ以外は何もせず通常フローへ（診断・相談・AI回答に一切干渉しない）
    if (isAwaitingReferral(userId)) {
      const answerKey = parseReferralAnswer(text);
      if (answerKey) return handleReferralAnswer(event, userId, answerKey);
    }
  }

  if (userId === process.env.ADMIN_USER_ID) {
    console.log("[skip] 管理者のメッセージ");
    return;
  }

  if (isGroup && mention && mention.mentionees) {
    const mentionedAdmin = mention.mentionees.some(
      (m) => m.userId === process.env.ADMIN_USER_ID
    );
    if (mentionedAdmin) {
      console.log("[skip] 管理者宛のメンション");
      return;
    }
  }

  // 「応答生成中...」をすぐに返す
  await client.replyMessage({
    replyToken: event.replyToken,
    messages: [{ type: "text", text: "応答生成中..." }],
  });

  // スレッド名（履歴シート名）とユーザー名を取得
  let threadName, displayName;
  if (isGroup) {
    const [groupSummary, memberProfile] = await Promise.all([
      client.getGroupSummary(threadId).catch(() => null),
      client.getGroupMemberProfile(threadId, userId).catch(() => null),
    ]);
    threadName = groupSummary?.groupName || threadId;
    displayName = memberProfile?.displayName || userId;
  } else {
    const profile = await client.getProfile(userId).catch(() => null);
    displayName = profile?.displayName || userId;
    threadName = `個別-${displayName}`;
  }

  // お客さまのメッセージをスプシに記録
  await appendHistory(threadId, threadName, userId, displayName, text);

  // スプシから3つのデータを並列取得
  const [systemPrompt, knowledge, history] = await Promise.all([
    fetchSystemPrompt(),
    fetchKnowledge(),
    fetchHistory(threadId, threadName, 10),
  ]);

  // Claude API で回答生成
  const reply = await generateReply(text, systemPrompt, knowledge, history);

  // Bot の回答をスプシに記録
  await appendHistory(threadId, threadName, "Bot", "Bot", reply);

  // 本回答を push message で送信（グループでも個別チャットでも to は groupId/userId でOK）
  await client.pushMessage({
    to: threadId,
    messages: [{ type: "text", text: reply }],
  });

  console.log(`[reply] ${reply.slice(0, 80)}...`);
}

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`line-group-bot running on port ${PORT}`);
  console.log(`SPREADSHEET_ID: ${process.env.SPREADSHEET_ID || "(未設定)"}`);
  console.log(`ADMIN_USER_ID: ${process.env.ADMIN_USER_ID || "(未設定 — 全メッセージに反応します)"}`);
  console.log(`GOOGLE_PLACES_API_KEY: ${process.env.GOOGLE_PLACES_API_KEY ? "設定済み（無料GBP診断 有効）" : "(未設定 — 無料GBP診断は動きません)"}`);
});
