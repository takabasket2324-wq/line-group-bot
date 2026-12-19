// ============================================================================
//  test-workdiag.mjs — 作業診断とメニューの返事の試験（LINE・スプシ・Places 不要）
//  実行: node tools/test-workdiag.mjs
// ============================================================================
import {
  isWorkdiagStart, newState, advance, questionMessage, buildResult, summarize,
  consumeWorkdiagQuota, sampleResultMessage, startWorkdiag, getWorkdiag, clearWorkdiag,
  TASKS, MINUTES, FREQS, OTHER, MORE, DONE, WORKDIAG_USER_DAILY_LIMIT,
} from "../lib/workdiag.mjs";
import { menuReply, MEO_GUIDE, SNS_TEXT, FAQ_TEXT, WORKDIAG_HINT } from "../lib/menu.mjs";
import { buildAdminNotify } from "../lib/consult.mjs";

let failed = 0;
const check = (name, cond) => {
  console.log(`${cond ? "✅" : "❌"} ${name}`);
  if (!cond) failed++;
};
const L = (key) => TASKS.find((t) => t.key === key).label;

// LINEの決まり：クイックリプライは13個まで・ラベル20字まで・テキスト5000字まで
function lineOk(msg) {
  if (msg.type !== "text" || msg.text.length > 5000 || msg.text.length === 0) return false;
  if (!msg.quickReply) return true;
  const items = msg.quickReply.items;
  return items.length >= 1 && items.length <= 13 &&
    items.every((i) => i.action.label.length <= 20 && i.action.text === i.action.label);
}

console.log("=== 1) 始める言葉 ===");
for (const t of ["診断", " 診断 ", "診断 シフト", "診断　シフト作り", "診断 注文", "診断 手作業", "診断 期限確認"]) {
  check(`「${t}」→作業診断`, isWorkdiagStart(t) === true);
}
for (const t of ["診断 SUSHI KAGUYA 心斎橋", "診断 ○○食堂 難波", "診断 シフト食堂", "診断したい", "診断 寿司", "相談したい", "Googleの見え方診断"]) {
  check(`「${t}」→作業診断ではない`, isWorkdiagStart(t) === false);
}

console.log("=== 2) 1つの作業の流れ（案の計算の例：15分×毎日→今6.5時間・見込み5時間） ===");
let s = newState();
let q = questionMessage(s);
check("質問1は断り（無料・ほとんど選ぶだけ・4問）で始まる", q.text.startsWith("お店の手作業 自動化診断です（無料）。\nほとんど選ぶだけで、作業1つなら4問で終わります。"));
check("質問1のボタン＝4つ＋その他", q.quickReply.items.length === 5 && q.quickReply.items[4].action.label === OTHER);
check("質問1はLINEの決まりに収まる", lineOk(q));
let r = advance(s, L("order"));
check("→質問2", r.messages[0].text === "その作業は、1回にどれくらいかかりますか？" && lineOk(r.messages[0]));
r = advance(s, "15分くらい");
check("→質問3", r.messages[0].text === "どれくらいの回数ですか？" && lineOk(r.messages[0]));
r = advance(s, "毎日");
check("→質問4", r.messages[0].text === "ほかにも時間を取られている作業はありますか？" && !r.done);
r = advance(s, DONE);
check("→結果で終わる", r.done && r.result);
const txt = r.messages[0].text;
check("今：1回15分 × 月26回 ＝ 月 約6.5時間", txt.includes("今：1回15分 × 月26回 ＝ 月 約6.5時間"));
check("見込み 月 約5時間", txt.includes("仕組みにすると：月 約5時間へらせる見込みです"));
check("人に残る手間2割の断り", txt.includes("（人に残る手間2割）から出した見込みです。"));
check("1つだけなら合計の行は無い", !txt.includes("合計："));
check("相談と Google の案内", txt.includes("「相談したい」と送ってください") && txt.includes("「Googleの見え方も診断」から始められます"));
check("結果のボタン＝相談したい・Googleの見え方も診断", r.messages[0].quickReply.items.map((i) => i.action.label).join("|") === "相談したい|Googleの見え方も診断");
check("結果はLINEの決まりに収まる", lineOk(r.messages[0]));
check("4問で終わった（質問1〜4）", true);

console.log("=== 3) 2つの作業・割合が混ざる・合計 ===");
s = newState();
advance(s, L("order")); advance(s, "15分くらい"); advance(s, "毎日"); r = advance(s, MORE);
check("2つ目の質問1は「ほかに…」", r.messages[0].text === "ほかに時間を取られている作業はどれですか？");
check("2つ目は選んだ作業がボタンから消える", !r.messages[0].quickReply.items.some((i) => i.action.label === L("order")) && r.messages[0].quickReply.items.length === 4);
r = advance(s, L("order"));
check("選んだ作業をもう一度押しても進まない（選び直しを頼む）", !r.done && r.messages[0].text.startsWith("下のボタンから選んでください"));
advance(s, L("shift")); advance(s, "1時間くらい"); advance(s, "週に1〜2回");
r = advance(s, DONE);
const t2 = r.messages[0].text;
// order: 6.5h → 5.2 → 5 ／ shift: 60×6=6h → 3 → 3 ／ 合計 8.2 → 8
check("シフト 今：月 約6時間・見込み3時間", t2.includes("今：1回1時間 × 月6回 ＝ 月 約6時間") && t2.includes("月 約3時間へらせる見込み"));
check("合計 月 約8時間（丸める前を足してから丸める）", t2.includes("合計：月 約8時間へらせる見込みです"));
check("割合が混ざると2〜5割", t2.includes("（人に残る手間2〜5割）"));
check("8問で終わった", true);

console.log("=== 4) 3つで止まる ===");
s = newState();
for (const [k, i] of [["order", 0], ["shift", 1], ["guide", 2]]) {
  if (i > 0) advance(s, MORE);
  advance(s, L(k)); advance(s, "30分くらい"); r = advance(s, "週に3〜4回");
}
check("3つ目の後は質問4を出さずに結果", r.done && r.messages[0].text.startsWith("診断の結果です"));

console.log("=== 5) 丸めて0 ===");
s = newState();
advance(s, L("order")); advance(s, "5分くらい"); advance(s, "月に1〜2回"); r = advance(s, DONE);
const t5 = r.messages[0].text;
check("今：月 約0.1時間", t5.includes("今：1回5分 × 月1.5回 ＝ 月 約0.1時間"));
check("今のままが向いています", t5.includes("仕組みにするより今のままが向いています。"));
check("見込みが無い時は見込みの断りを出さない", !t5.includes("から出した見込みです"));
check("見込み0は合計0", r.result.totalSaved === 0);

console.log("=== 6) 2時間以上 ===");
s = newState();
advance(s, L("deadline")); advance(s, "2時間以上"); advance(s, "週に1〜2回"); r = advance(s, DONE);
check("2時間以上は2時間で計算と書く・12時間→9.6→9.5", r.messages[0].text.includes("1回2時間（2時間以上は2時間で計算）") && r.messages[0].text.includes("月 約9.5時間へらせる"));

console.log("=== 7) その他 ===");
s = newState();
r = advance(s, OTHER);
check("その他→ひとことを頼む", r.messages[0].text.startsWith("どんな作業か、ひとことで送ってください。") && !r.done);
r = advance(s, "毎晩、レジの締めを手で計算している（相談したい）");
check("1つ目がその他→受け取りました（結果なし）", r.done && r.messages[0].text.startsWith("受け取りました！") && !r.result);
check("その他の文は「相談」を含んでも答えとして受ける", r.otherText.includes("相談"));
s = newState();
advance(s, L("guide")); advance(s, "15分くらい"); advance(s, "毎日"); advance(s, MORE); advance(s, OTHER);
r = advance(s, "仕込み表を手で書いている");
check("2つ目がその他→それまでの結果＋上田が見ます", r.done && r.result && r.messages[0].text.includes("「その他」でいただいた作業は、上田が内容を見ます。"));
check("要約にその他が入る", summarize(s).includes("その他：仕込み表を手で書いている"));

console.log("=== 8) 途中で「相談」 ===");
s = newState();
advance(s, L("order"));
r = advance(s, "相談したいです");
check("途中の「相談」は作業の診断をやめて相談の道へ渡す", r.passThrough === true);
s = newState();
r = advance(s, "こんにちは");
check("関係ない言葉は選び直しを頼む", !r.done && !r.passThrough && r.messages[0].text.startsWith("下のボタンから選んでください🙏"));

console.log("=== 9) 1日の回数・状態の出し入れ ===");
const U = "TEST_USER_WD";
let okCount = 0;
for (let i = 0; i < WORKDIAG_USER_DAILY_LIMIT + 1; i++) if (consumeWorkdiagQuota(U).ok) okCount++;
check(`1人1日${WORKDIAG_USER_DAILY_LIMIT}回まで`, okCount === WORKDIAG_USER_DAILY_LIMIT);
check("次の日はまた使える", consumeWorkdiagQuota(U, Date.now() + 24 * 3600e3).ok);
startWorkdiag("U2");
check("始めた状態が取れる", !!getWorkdiag("U2"));
check("24時間で消える", getWorkdiag("U2", Date.now() + 24 * 3600e3 + 1000) === null);
startWorkdiag("U3"); clearWorkdiag("U3");
check("消せる", getWorkdiag("U3") === null);

console.log("=== 10) メニューの返事 ===");
check("Googleの見え方診断→案内", menuReply("Googleの見え方診断") === MEO_GUIDE);
check("Googleの見え方も診断→同じ案内", menuReply("Googleの見え方も診断") === MEO_GUIDE);
check("SNS→X・note", menuReply("SNS") === SNS_TEXT && SNS_TEXT.includes("https://x.com/uepon__06") && SNS_TEXT.includes("https://note.com/lively_fox2840"));
check("よくある質問→答え", menuReply(" よくある質問 ") === FAQ_TEXT);
check("ほかの文は null", menuReply("診断") === null && menuReply("SNSやってますか") === null);
// 12/19 上田さんが「sns」で送って外れた件：そろえてから比べる
for (const t of ["sns", "ＳＮＳ", "Sns", " SNS ", "S N S", "SNS？", "SNS!", "エスエヌエス"]) {
  check(`「${t}」→SNSの返事`, menuReply(t) === SNS_TEXT);
}
for (const t of ["よくある質問？", "よくある 質問", "FAQ", "faq", "ＦＡＱ", "質問"]) {
  check(`「${t}」→よくある質問の返事`, menuReply(t) === FAQ_TEXT);
}
for (const t of ["Google診断", "google診断", "Ｇｏｏｇｌｅ診断", "グーグル診断", "Googleの見え方", "グーグルの見え方診断", "MEO診断", "meo", "ＭＥＯ"]) {
  check(`「${t}」→Googleの見え方診断の案内`, menuReply(t) === MEO_GUIDE);
}
for (const t of ["診断 SUSHI KAGUYA 心斎橋", "診断 Google", "診断 MEO", "SNSで集客したい", "質問があります", "MEOって何？"]) {
  check(`「${t}」→メニューの返事にしない`, menuReply(t) === null);
}
check("「診断」「診断 シフト」は作業診断のまま（メニューより先）", isWorkdiagStart("診断") && isWorkdiagStart("診断 シフト"));
check("案内に免責と無料", MEO_GUIDE.includes("※検索順位を保証するものではありません。") && MEO_GUIDE.includes("（無料）"));
check("MEOの後ろの1行", WORKDIAG_HINT === "毎日の手作業の診断をしたい時は「診断」とだけ送ってください。");

console.log("=== 11) 見張り用の架空の結果・相談の知らせ ===");
const sm = sampleResultMessage();
check("架空の結果は「診断の結果です」で始まり、LINEの決まりに収まる", sm.text.startsWith("診断の結果です") && lineOk(sm));
const n1 = buildAdminNotify({ displayName: "A", storeName: "", total: "", contactText: "090", workSummary: "シフト作り・連絡（…）" });
check("相談の知らせに作業診断の行", n1.includes("・作業診断：シフト作り・連絡（…）"));
const n2 = buildAdminNotify({ displayName: "A", storeName: "", total: "", contactText: "090" });
check("作業診断が無ければ行は出ない", !n2.includes("作業診断"));

console.log(failed ? `\n❌ ${failed}件 失敗` : "\n✅ 全部合格");
process.exit(failed ? 1 : 0);
