// What `npm run sample` writes: plans, decks, notebooks and entries picked to look different from each other

const R = 1, W = 2, S = 4, L = 8, V = 16, G = 32, C = 64, X1 = 128, X2 = 256;
const DAILY = 127, WEEKDAYS = 0b0111110, WEEKEND = 0b1000001;

const rows = (text) => text.trim().split("\n").map((l) => l.split("|").map((c) => c.trim()));

const n2 = rows(`
経験|experience|けいけん
影響|influence, effect|えいきょう
環境|environment|かんきょう
状況|situation|じょうきょう
解決|solution, settlement|かいけつ
責任|responsibility|せきにん
納得|consent, being convinced|なっとく
矛盾|contradiction|むじゅん
曖昧|vague, ambiguous|あいまい
我慢|patience, endurance|がまん
面倒|trouble, a bother|めんどう
意外|unexpected|いがい
微妙|subtle, questionable|びみょう
偶然|by chance|ぐうぜん
大袈裟|exaggerated|おおげさ
心配性|a worrier|しんぱいしょう
取り消す|to cancel, to take back|とりけす
引き受ける|to take on, to accept|ひきうける
見逃す|to overlook, to let slip|みのがす
打ち合わせ|a preparatory meeting|うちあわせ
思い切って|boldly, taking the plunge|おもいきって
せっかく|with much trouble, since it is a rare chance
やっぱり|as expected, after all
とりあえず|for now, first of all
うっかり|carelessly, absentmindedly
ぎりぎり|just barely, at the last moment
申し訳ございませんが、少々お待ちいただけますでしょうか|I am terribly sorry, but could you wait for a moment?|もうしわけございませんが、しょうしょうおまちいただけますでしょうか
猿も木から落ちる|Even monkeys fall from trees|さるもきからおちる
一石二鳥|two birds with one stone|いっせきにちょう
七転び八起き|fall seven times, get up eight|ななころびやおき
`);

const kanji = rows(`
鬱|depression, gloom (29 strokes)|うつ
薔薇|rose|ばら
躊躇|hesitation|ちゅうちょ
朧|hazy|おぼろ
凸|convex|とつ
凹|concave|おう
峠|mountain pass|とうげ
雫|droplet|しずく
凪|calm at sea|なぎ
蛍|firefly|ほたる
霧|fog|きり
嵐|storm|あらし
渦|whirlpool|うず
虹|rainbow|にじ
暁|daybreak|あかつき
`);

const spanish = rows(`
madrugar|to get up early|Hoy he madrugado para ver el amanecer.
la sobremesa|the chat after a meal|
aprovechar|to make the most of|Hay que aprovechar el buen tiempo.
echar de menos|to miss someone|Te echo mucho de menos.
el ayuntamiento|town hall|
empalagar|to be sickly sweet|
estrenar|to use or wear for the first time|
trasnochar|to stay up very late|
¿Me pones una caña?|Can I get a small beer?|
¡Qué guay!|How cool!|
tutear|to address someone as tú|
el puente|a bridge, or a long weekend|
desvelarse|to be unable to sleep|
friolero|someone always feeling the cold|
el enchufe|a plug, or a useful contact|
ojalá|hopefully, if only|Ojalá no llueva mañana.
`);

const subjunctive = rows(`
Espero que tú ___ (venir)|vengas
Dudo que ellos ___ (saber)|sepan
Es posible que ___ (llover)|llueva
Quiero que me lo ___ (decir, tú)|digas
Cuando ___ (llegar, nosotros)|lleguemos
Aunque ___ (ser) difícil|sea
Si yo ___ (tener) dinero|tuviera
`);

const chem = rows(`
Sₙ2|Backside attack in one step, inverts the stereocentre|Strong nucleophile, polar aprotic solvent, primary carbon
Sₙ1|Two steps through a carbocation, racemises|Tertiary carbon, polar protic solvent
E2|Strong base, one step, needs anti-periplanar H|
E1|Through a carbocation, favours the more substituted alkene|
Markovnikov addition|H goes to the carbon with more hydrogens|
Grignard reagent|R-Mg-X, adds carbon to carbonyls|Keep everything dry
Diels-Alder|Diene + dienophile → cyclohexene|[4 + 2] cycloaddition
Aldol condensation|Enolate attacks a carbonyl, then loses water|
pKa of acetic acid|4.76|
pKa of ethanol|about 16|
Hybridisation of the carbon in CO₂|sp|
IR stretch near 1700 cm⁻¹|C=O, a carbonyl|
Draw the mechanism for acid-catalysed esterification, and name every intermediate in order|Protonate the carbonyl, alcohol attacks, proton transfer, water leaves, deprotonate. Intermediates: oxocarbenium ion, tetrahedral intermediate, protonated ester.|Also called Fischer esterification
`);

const korean = rows(`
안녕하세요|hello
감사합니다|thank you
물|water
학교|school
주세요|please give me
얼마예요?|How much is it?
괜찮아요|It is okay
맛있어요|It is delicious
`);

const travel = rows(`
Where is the gate?|搭乗口はどこですか
I have a reservation|予約しています
Could I check out at eleven?|11時にチェックアウトできますか
The air conditioning is broken|エアコンが壊れています
`);

const kana = rows(`
あ|a
い|i
う|u
え|e
お|o
か|ka
き|ki
く|ku
け|ke
こ|ko
`);

export const DECKS = [
  { key: "n2", plan: "jp", name: "N2 Vocabulary", cards: n2, max: [6, 60], rate: 0.88, today: 0.4, pics: true, voice: "ja", pad: [480, (i) => [`第${i}課の単語`, `Word number ${i}`, `だい${i}かのたんご`]] },
  { key: "kanji", plan: "jp", name: "漢字", cards: kanji, max: [3, 30], rate: 0.64, today: 1 },
  { key: "listen", plan: "jp", name: "Sentences Heard in Podcasts, Dramas and at the Konbini", cards: n2.slice(21, 30).map(([a, b, c]) => [b, a, c]), max: [2, 20], rate: 0.8, today: 0 },
  { key: "skip", plan: "jp", name: "Keigo", cards: n2.slice(8, 20), max: [5, 25], rate: 0.75, today: 0, skipped: true },
  { key: "es", plan: "es", name: "Palabras de Madrid", cards: spanish, max: [4, 40], rate: 0.97, today: 1, voice: "es" },
  { key: "subj", plan: "es", name: "Subjuntivo", cards: subjunctive, max: [1, 10], rate: 0.55, today: 1 },
  { key: "chem", plan: "chem", name: "Reactions and Mechanisms", cards: chem, max: [2, 25], rate: 0.71, today: 0.5, pics: true },
  { key: "exam", plan: "chem", name: "Past Exam Questions 2014 to 2025", cards: [], max: [300, 2500], rate: 0.6, today: 0, pad: [1600, (i) => [`Past paper question ${i}`, `See the mark scheme, part ${i % 9 + 1}`]], start: 1200 },
  { key: "ko", plan: "ko", name: "First Words", cards: korean, max: [10, 60], rate: 0.8, today: 0, unseen: true, voice: "ko" },
  { key: "geo", plan: "cjk", name: "世界の首都と国旗と有名な建物をすべて覚えるための単語帳", cards: rows("オーストラリア|キャンベラ\nブラジル|ブラジリア\nカナダ|オタワ\nトルコ|アンカラ\nスイス|ベルン"), max: [5, 50], rate: 0.9, today: 0 },
  { key: "travel", name: "Airport and Hotel", cards: travel },
  { key: "kana", name: "Kana", cards: kana },
  { key: "empty", name: "Ideas for Later", cards: [] },
];

export const PLANS = [
  {
    key: "jp", name: "Japanese N2 by Summer", days: 150, skip: 0.06, streak: 23,
    custom: [["Kanji", "#A8485A"], ["Immersion", "#3F7F8C"]],
    units: [["page/pages", "leaf/leaves"], ["episode/episodes"], ["chapter"], ["chapters of the advanced workbook and its companion audio"], ["pages of the intermediate reading workbook, with its listening section and the answer key"]],
    resources: [
      ["NHK News Web Easy", "Website", "https://www3.nhk.or.jp/news/easy/", "Short articles with furigana"],
      ["Shin Kanzen Master N2", "Textbook", null, "Grammar book first, then reading. Answers are in the thin booklet at the back."],
      ["Yotsuba&! 4", "Manga", null, null],
      ["Nihongo con Teppei", "Podcast", "https://nihongoconteppei.com", null],
      ["Terrace House", "TV show", "https://www.netflix.com", "Japanese subtitles only"],
      ["Jisho", "Dictionary", "https://jisho.org", null],
      ["Tutor on Thursdays", null, null, "Bring two questions"],
    ],
    todos: [
      { text: "Read one NHK Easy article", cat: R | V, freq: DAILY, unit: 0, res: [0], decks: ["n2"], done: { mins: 18, num: 2 }, log: 0.7, mins: [8, 25], num: [1, 3] },
      { text: "Write three lines in the diary", cat: W, freq: DAILY, books: ["grammar"], done: { mins: 12, details: "Wrote about the rain and the late bus." }, log: 0.5, mins: [5, 20] },
      { text: "Shadow", cat: S | L, freq: DAILY, res: [3], log: 0.45, mins: [10, 30] },
      { text: "Work through Shin Kanzen Master and mark every grammar point that still feels shaky", cat: G | R | X1, freq: DAILY, unit: 2, res: [1, 5], decks: ["n2", "kanji", "listen"], books: ["grammar", "listening"], log: 0.3, mins: [25, 90], num: [1, 2] },
      { text: "Immersion hour", cat: R | W | S | L | V | G | C | X1 | X2, freq: DAILY, unit: 1, res: [2, 4], log: 0.35, mins: [40, 130], num: [1, 4] },
      { text: "Copy out ten kanji", cat: X1, freq: DAILY, skipped: true, log: 0.2, mins: [10, 20] },
      { text: "Conversation with tutor", cat: S, freq: 0b0010000, res: [6], log: 0.14, mins: [60, 60] },
      { text: "Watch something with no subtitles", cat: L | C | X2, freq: WEEKEND, res: [4], log: 0.2, mins: [24, 110] },
      { text: "Mock exam", cat: R | L | V | G, freq: 1, unit: 3, log: 0.06, mins: [150, 200], num: [1, 12] },
    ],
    free: [["Everything at once", R | W | S | L | V | G | C | X1 | X2, 5999, null, 999, 4], ["Karaoke with Yuki", S | C | X2, 145, "Sang three songs without romaji."], ["Read the back of a shampoo bottle", R, 2, null], ["Museum audio guide", L | C, 75, "https://www.tnm.jp\nUnderstood maybe half."]],
  },
  {
    key: "es", name: "Español para Madrid", days: 180, skip: 0.15, streak: 4,
    units: [["minuto/minutos"], ["capítulo/capítulos"]],
    resources: [["iTalki", "Website", "https://www.italki.com", null], ["La sombra del viento", "Novel", null, "Chapter 9 next"]],
    todos: [
      { text: "Hablar con Marta", cat: S | L, freq: DAILY, unit: 0, res: [0], done: { mins: 35, num: 35 }, log: 0.6, mins: [10, 90], num: [10, 90] },
      { text: "Leer la novela", cat: R | C, freq: DAILY, unit: 1, res: [1], books: ["recipes"], done: { mins: 41, frac: "1/2" }, log: 0.6, mins: [10, 100], num: [1, 3] },
    ],
    free: [["Cook a tortilla from a Spanish recipe", R | C, 50, "Burnt the first one."]],
  },
  {
    key: "chem", name: "Organic Chemistry Final", days: 32, skip: 0.1, streak: 9,
    custom: [["Lab", "#4F7A3A"]],
    units: [["problem/problems"], ["lecture/lectures"]],
    resources: [["Clayden", "Textbook", null, "Chapters 10 to 21"], ["Lecture recordings", "Video", "https://example.com/lectures", null], ["Office hours", null, null, "Room 4.12, Tuesdays at 14:00"]],
    todos: [
      { text: "Problem set", cat: W | X1, freq: DAILY, unit: 0, res: [0], decks: ["chem"], books: ["lab"], log: 0.7, mins: [30, 120], num: [4, 25] },
      { text: "Rewatch one lecture", cat: L, freq: DAILY, unit: 1, res: [1], done: { mins: 52, num: 1 }, log: 0.4, mins: [45, 60], num: [1, 1] },
      { text: "Write up the lab report", cat: W | X1, freq: WEEKEND, books: ["lab"], log: 0.1, mins: [60, 180] },
    ],
    free: [],
  },
  {
    key: "ko", name: "Korean, Slowly", days: 0, resources: [], units: [],
    todos: [{ text: "Learn to read Hangul", cat: R, freq: DAILY }, { text: "Listen to one song", cat: L | C, freq: DAILY }], free: [],
  },
  {
    key: "guitar", name: "Guitar", days: 40, skip: 0.5, streak: 0, color: [[C, "#7A5C99"]],
    units: [["song/songs"]], resources: [["Justin Guitar", "Website", "https://www.justinguitar.com", null]],
    todos: [
      { text: "Scales", cat: C, freq: DAILY, log: 0.4, mins: [10, 15] },
      { text: "Barre chords until they ring", cat: C, freq: DAILY, res: [0], log: 0.4, mins: [5, 25] },
      { text: "Play along", cat: L | C, freq: DAILY, unit: 0, log: 0.3, mins: [10, 40], num: [1, 5] },
    ], free: [],
  },
  {
    // Nothing is ever due on the day it is written, so the streak shows its (!)
    key: "thesis", name: "Thesis", days: 30, skip: 0.15, streak: 11, idleToday: true,
    units: [["word/words"]], resources: [["Zotero", "App", "https://www.zotero.org", null]],
    todos: [{ text: "Write", cat: W, freq: "notToday", unit: 0, res: [0], log: 0.9, mins: [45, 240], num: [150, 999] }], free: [],
  },
  {
    key: "cjk", name: "世界一周旅行のための地理と歴史と言語の学習計画", days: 14, skip: 0.4, streak: 1,
    units: [["ページ"]], resources: [["地球の歩き方", "ガイドブック", null, "図書館で借りた"]],
    todos: [{ text: "ガイドブックを読んで行きたい場所をノートに書き出す", cat: R | W | C, freq: DAILY, unit: 0, res: [0], log: 0.5, mins: [15, 50], num: [3, 30] }, { text: "地図を見る", cat: C, freq: DAILY, log: 0.3, mins: [5, 10] }], free: [],
  },
  { key: "hidden", name: "Winter Break Reading", days: 20, skip: 0.6, disabled: true, units: [["book/books"]], resources: [["Library card", null, null, null]], todos: [{ text: "Read before bed", cat: R, freq: DAILY, unit: 0, log: 0.6, mins: [20, 70], num: [1, 1] }], free: [] },
  { key: "gone", name: "French A1 (2025)", days: 60, skip: 0.4, offset: 120, deleted: true, units: [["lesson/lessons"]], resources: [], todos: [{ text: "Duolingo", cat: V, freq: DAILY, unit: 0, log: 0.8, mins: [5, 20], num: [1, 6] }], free: [] },
];

// Page blocks in the notebook editor's own format
const t = (text, ...marks) => ({ type: "text", text, ...(marks.length ? { marks } : {}) });
const bold = { type: "bold" }, italic = { type: "italic" };
const style = (color, fontSize = null) => ({ type: "textStyle", attrs: { color, fontSize } });
const mark = (color) => ({ type: "highlight", attrs: { color } });
const link = (href) => ({ type: "link", attrs: { href } });
// An empty text would make the editor drop the whole page
const p = (...parts) => {
  const content = parts.filter((x) => x !== "").map((x) => (typeof x === "string" ? t(x) : x));
  return { type: "paragraph", attrs: { textAlign: null }, ...(content.length ? { content } : {}) };
};
const list = (type, items) => ({ type, content: items.map((i) => ({ type: "listItem", content: [p(i)] })) });
const table = (cells) => ({ type: "table", content: cells.map((row, i) => ({ type: "tableRow", content: row.map((c) => ({ type: i ? "tableCell" : "tableHeader", content: [p(c)] })) })) });
const reveal = (prompt, answer) => ({ type: "revealBlock", attrs: { prompt, answer } });
const pic = (name) => ({ type: "image", attrs: { src: `pages/images/sample-${name}.png`, rawPath: `pages/images/sample-${name}.png`, alt: null, title: null, width: null, height: null } });

export const NOTEBOOKS = [
  { key: "grammar", name: "Japanese Grammar, Page by Page", pages: [
    { title: "〜ようにする and 〜ようになる", about: "Trying to versus coming to", ago: 2, doc: [
      p(t("Effort against result", bold, style(null, "22px"))),
      p("Use ", t("〜ようにする", bold, style("#A8485A")), " for something you ", t("try", italic), " to do, and ", t("〜ようになる", bold, style("#3F6E9A")), " for a change that ", t("happened", italic), "."),
      table([["Form", "Meaning", "Example"], ["ようにする", "make an effort to", "毎日歩くようにする"], ["ようになる", "come to be able to", "読めるようになった"]]),
      p(),
      reveal("毎日野菜を食べるようにしています。", "I try to eat vegetables every day."),
      p(t("Mistake I keep making: using なる for habits.", mark("#F8E3A1"))),
    ] },
    { title: "は or が", about: "Topic versus subject", ago: 9, doc: [list("bulletList", ["は marks what the sentence is about", "が points at new information", "が inside a relative clause, always"]), p("More at ", t("Tae Kim", link("https://guidetojapanese.org/learn/grammar/")), ".")] },
    { title: "Keigo", about: null, ago: 31, doc: [list("orderedList", ["Teineigo: です and ます", "Sonkeigo: raise the other person", "Kenjougo: lower yourself"])] },
    { title: "Every conditional in one place: と, ば, たら and なら, and when each of them sounds wrong", about: "Long page", ago: 64, doc: Array.from({ length: 24 }, (_, i) => p(`${i + 1}. ${["春になると桜が咲く。", "安ければ買います。", "着いたら電話して。", "京都なら、秋がいい。"][i % 4]} ${["A natural result that always follows.", "A condition that has to hold first.", "One thing after another, the safest choice.", "Picking up what someone just said."][i % 4]}`)) },
    { title: "Blank page", about: null, ago: 0, doc: [p()] },
  ] },
  { key: "listening", name: "Things I Heard", pages: [
    { title: "Teppei, episode 212", about: "About 80 percent", ago: 1, audio: "ja", doc: [p("He talks about ramen, then loses the thread completely."), list("bulletList", ["並ぶ: to queue", "替え玉: a noodle refill"])] },
    { title: "Station announcements", about: "Shinjuku, recorded by me", ago: 40, audio: "ja", doc: [p("まもなく、二番線に電車が参ります。")] },
    { title: "Radio", about: null, ago: 95, doc: [p("Too fast. Try again in a month.")] },
  ] },
  { key: "lab", name: "Lab Notebook, Semester Two", pages: [
    { title: "Aspirin synthesis", about: "Yield 71%", ago: 5, doc: [pic("ring"), table([["Step", "Amount", "Time"], ["Salicylic acid", "2.0 g", "0 min"], ["Acetic anhydride", "5 mL", "2 min"], ["Sulfuric acid", "5 drops", "3 min"], ["Ice bath", "", "20 min"]]), p(t("Crystals were slightly yellow.", style("#B96A2B")))] },
    { title: "Melting points", about: null, ago: 12, doc: [p("Aspirin: 135 °C, measured 131 to 134.")] },
  ] },
  { key: "recipes", name: "Recetas", pages: [{ title: "Tortilla de patatas", about: "Con cebolla, siempre", ago: 18, doc: [pic("hills"), list("orderedList", ["Pelar seis patatas", "Freír despacio", "Mezclar con cinco huevos", "Dar la vuelta con valor"])] }] },
  { key: "blank", name: "Untouched Notebook", pages: [] },
];
