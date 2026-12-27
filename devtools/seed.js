// Fills a fresh dev app with sample data through its own commands. Run with `npm run look -- seed` or `seed:stress`
// eslint-disable-next-line no-unused-vars
async function seed(helpers, kind, force) {
const invoke = helpers.invoke;

// Only dev builds carry the bridge, and they refuse to start on the release app's data
if ((await invoke("get_plans")).length && !force) return "Skipped: this app already has plans. Add --force to add sample data on top.";

const stress = kind === "stress";
const long = (s) => (stress ? `${s} for Everyday Speaking and Listening Comprehension Practice` : s);
const ALL_DAYS = 127;
const WEEKDAYS = 0b0111110;
const made = { plans: 0, decks: 0, cards: 0, todos: 0, resources: 0, notebooks: 0, pages: 0 };

async function deck(name, cards) {
  const g = await invoke("create_deck", { name });
  made.decks++;
  for (const [front, back, support] of cards) {
    await invoke("create_card", { card: { group_id: g.id, front, back, show_similar: true, is_uploaded: false, support: support ?? null, media: [] } });
    made.cards++;
  }
  return g;
}

const doc = (...paras) => JSON.stringify({ type: "doc", content: paras.map((t) => ({ type: "paragraph", content: t ? [{ type: "text", text: t }] : [] })) });

async function notebook(name, pages) {
  const g = await invoke("create_notebook", { name });
  made.notebooks++;
  for (const [title, description, ...paras] of pages) {
    await invoke("create_page", { page: { group_id: g.id, title, description, content: doc(...paras), audio_file: null } });
    made.pages++;
  }
  return g;
}

const vocab = [
  ["勉強", "study", "べんきょう"], ["先生", "teacher", "せんせい"], ["電車", "train", "でんしゃ"], ["約束", "promise", "やくそく"],
  ["経験", "experience", "けいけん"], ["準備", "preparation", "じゅんび"], ["説明", "explanation", "せつめい"], ["必要", "necessary", "ひつよう"],
  ["benkyou", "to study"], ["omoshiroi", "interesting"], ["tsukareta", "tired"], ["isogashii", "busy"],
];
const spanish = [["la biblioteca", "library"], ["el ayuntamiento", "town hall"], ["madrugar", "to get up early"], ["la sobremesa", "chatting after a meal"], ["aprovechar", "to make the most of"], ["el desarrollo", "development"]];
const extra = stress ? Array.from({ length: 48 }, (_, i) => [`Supercalifragilisticexpialidocious${i}`, `一二三四五六七八九十一二三四五六七八九十 ${i}`]) : [];

const core = await deck(long("Core Vocabulary"), [...vocab, ...extra]);
const kanji = await deck(stress ? "漢字N3の読み方と書き方の練習帳" : "Kanji N3", vocab.slice(0, 8).map(([k, m, r]) => [k, `${r} · ${m}`]));
const verbs = await deck(long("Verb Conjugation"), [["食べる (te form)", "食べて"], ["行く (past)", "行った"], ["する (potential)", "できる"], ["来る (volitional)", "来よう"]]);
const es = await deck(long("Spanish Phrases"), spanish);
await deck(long("Travel Phrases"), [["Where is the station?", "駅はどこですか"], ["One ticket, please", "切符を一枚ください"]]);

async function plan(name, decks, todos, resources) {
  const p = await invoke("create_plan", { name });
  made.plans++;
  for (const d of decks) {
    await invoke("add_group_to_plan", { category: 0, groupId: d.id, planId: p.id, scheduler: { group_id: d.id, max_new: 10, max_review: 60, can_overflow: false } });
  }
  const res = [];
  for (const [rname, type, url, notes] of resources) {
    res.push(await invoke("create_resource", { resource: { plan_id: p.id, name: rname, resource_type: type, url, notes } }));
    made.resources++;
  }
  for (const [text, category, frequency, linkDeck, linkRes] of todos) {
    const t = await invoke("create_todo", { todo: { plan_id: p.id, text, frequency, category, variant_id: null } });
    if (linkDeck) await invoke("set_todo_groups", { todoId: t.id, groupIds: [linkDeck.id] });
    if (linkRes != null && res[linkRes]) await invoke("set_todo_resources", { todoId: t.id, resourceIds: [res[linkRes].id] });
    made.todos++;
  }
  p.res = res;
  return p;
}

const jp = await plan(stress ? "日本語能力試験N3合格のための毎日の学習計画とその記録" : "Japanese N3 Prep", [core, kanji, verbs], [
  [long("Read one NHK Easy article"), 1, ALL_DAYS, null, 0],
  [long("Shadow a podcast episode"), 8 | 4, WEEKDAYS, null, 1],
  [long("Write a diary entry"), 2 | 32, ALL_DAYS, core],
  ["Review grammar notes", 32, 0b1000001],
  ...(stress ? Array.from({ length: 8 }, (_, i) => [`Extra practice task number ${i + 1} with a rather long description that wraps`, 1 << (i % 7), ALL_DAYS]) : []),
], [
  ["NHK News Web Easy", "Website", "https://www3.nhk.or.jp/news/easy/", "Short articles with furigana"],
  [long("Nihongo con Teppei"), "Podcast", "https://nihongoconteppei.com", null],
  ["Tobira textbook", "Book", null, "Chapters 3 to 6"],
]);
await plan(long("Spanish Conversation"), [es], [
  ["Speak with a tutor for 30 minutes", 4, 0b0101010, null, 0],
  ["Watch an episode without subtitles", 8, ALL_DAYS],
], [["iTalki", "Website", "https://www.italki.com", null]]);

const grammar = await notebook(long("Grammar Notes"), [
  ["〜ようにする", "Making an effort to", "Used for habits you try to build.", "毎日日本語を話すようにしています。"],
  [long("Te form uses"), null, "Requests, sequences and permission.", "", "食べてもいいですか。"],
  ["Particles は and が", "Topic versus subject", "は marks the topic, が marks new information."],
]);
const journal = await notebook("Listening Journal", [["Episode 12", "Teppei", "Understood about 70 percent."]]);

// Stress extremes: a long unit, every category, every attachment, plus a finished and a skipped todo
if (stress) {
  const unit = await invoke("create_unit", { planId: jp.id, names: ["chapters of the advanced workbook and its companion audio"] });
  const t = await invoke("create_todo", { todo: { plan_id: jp.id, text: "Tobira", frequency: ALL_DAYS, category: 127, variant_id: unit } });
  made.todos++;
  await invoke("set_todo_groups", { todoId: t.id, groupIds: [core.id, kanji.id, verbs.id, grammar.id, journal.id] });
  await invoke("set_todo_resources", { todoId: t.id, resourceIds: jp.res.map((r) => r.id) });
  const todos = await invoke("get_todos", { planId: jp.id });
  const diary = todos.find((x) => x.text.startsWith("Write a diary entry"));
  await invoke("complete_todo", { todoId: diary.id, timeSpentMinutes: 25, numValue: 999, numFraction: null, variantId: unit, details: null, resourceIds: [], groupIds: [], groupPages: [], category: diary.category, text: null });
  const extraTask = todos.find((x) => x.text.startsWith("Extra practice task number 1 "));
  await invoke("set_todo_skipped", { todoId: extraTask.id, skipped: true });
}

await invoke("add_group_time", { groupId: core.id, minutes: 14 });
await invoke("add_group_time", { groupId: kanji.id, minutes: 6 });

return `Seeded ${kind}: ${Object.entries(made).map(([k, v]) => `${v} ${k}`).join(", ")}. Plan ${jp.id} is the main one.`;
}
