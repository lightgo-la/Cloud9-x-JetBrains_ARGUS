// Champion names in the language of the page, the search for them, and who has played what.
import { esc } from "./dom.js";
import { getLang, t } from "./i18n.js";

export const ROLES = ["top", "jungle", "mid", "bot", "support"];

// Names as in Riot's Data Dragon 16.23.1 (ko_KR); the keys are those of the champion table.
const KO = {
  aatrox: "아트록스", ahri: "아리", akali: "아칼리", akshan: "아크샨", alistar: "알리스타", ambessa: "암베사", amumu: "아무무", anivia: "애니비아", annie: "애니",
  aphelios: "아펠리오스", ashe: "애쉬", aurelionsol: "아우렐리온 솔", aurora: "오로라", azir: "아지르", bard: "바드", belveth: "벨베스", blitzcrank: "블리츠크랭크", brand: "브랜드",
  braum: "브라움", briar: "브라이어", caitlyn: "케이틀린", camille: "카밀", cassiopeia: "카시오페아", chogath: "초가스", corki: "코르키", darius: "다리우스", diana: "다이애나",
  drmundo: "문도 박사", draven: "드레이븐", ekko: "에코", elise: "엘리스", evelynn: "이블린", ezreal: "이즈리얼", fiddlesticks: "피들스틱", fiora: "피오라", fizz: "피즈",
  galio: "갈리오", gangplank: "갱플랭크", garen: "가렌", gnar: "나르", gragas: "그라가스", graves: "그레이브즈", gwen: "그웬", hecarim: "헤카림", heimerdinger: "하이머딩거",
  hwei: "흐웨이", illaoi: "일라오이", irelia: "이렐리아", ivern: "아이번", janna: "잔나", jarvaniv: "자르반 4세", jax: "잭스", jayce: "제이스", jhin: "진", jinx: "징크스",
  ksante: "크산테", kaisa: "카이사", kalista: "칼리스타", karma: "카르마", karthus: "카서스", kassadin: "카사딘", katarina: "카타리나", kayle: "케일", kayn: "케인",
  kennen: "케넨", khazix: "카직스", kindred: "킨드레드", kled: "클레드", kogmaw: "코그모", leblanc: "르블랑", leesin: "리 신", leona: "레오나", lillia: "릴리아",
  lissandra: "리산드라", locke: "로크", lucian: "루시안", lulu: "룰루", lux: "럭스", malphite: "말파이트", malzahar: "말자하", maokai: "마오카이", masteryi: "마스터 이",
  mel: "멜", milio: "밀리오", missfortune: "미스 포츈", mordekaiser: "모데카이저", morgana: "모르가나", naafiri: "나피리", nami: "나미", nasus: "나서스", nautilus: "노틸러스",
  neeko: "니코", nidalee: "니달리", nilah: "닐라", nocturne: "녹턴", nunuwillump: "누누와 윌럼프", olaf: "올라프", orianna: "오리아나", ornn: "오른", pantheon: "판테온",
  poppy: "뽀삐", pyke: "파이크", qiyana: "키아나", quinn: "퀸", rakan: "라칸", rammus: "람머스", reksai: "렉사이", rell: "렐", renataglasc: "레나타 글라스크",
  renekton: "레넥톤", rengar: "렝가", riven: "리븐", rumble: "럼블", ryze: "라이즈", samira: "사미라", sejuani: "세주아니", senna: "세나", seraphine: "세라핀", sett: "세트",
  shaco: "샤코", shen: "쉔", shyvana: "쉬바나", singed: "신지드", sion: "사이온", sivir: "시비르", skarner: "스카너", smolder: "스몰더", sona: "소나", soraka: "소라카",
  swain: "스웨인", sylas: "사일러스", syndra: "신드라", tahmkench: "탐 켄치", taliyah: "탈리야", talon: "탈론", taric: "타릭", teemo: "티모", thresh: "쓰레쉬",
  tristana: "트리스타나", trundle: "트런들", tryndamere: "트린다미어", twistedfate: "트위스티드 페이트", twitch: "트위치", udyr: "우디르", urgot: "우르곳", varus: "바루스",
  vayne: "베인", veigar: "베이가", velkoz: "벨코즈", vex: "벡스", vi: "바이", viego: "비에고", viktor: "빅토르", vladimir: "블라디미르", volibear: "볼리베어", warwick: "워윅",
  wukong: "오공", xayah: "자야", xerath: "제라스", xinzhao: "신 짜오", yasuo: "야스오", yone: "요네", yorick: "요릭", yunara: "유나라", yuumi: "유미", zaahen: "자헨",
  zac: "자크", zed: "제드", zeri: "제리", ziggs: "직스", zilean: "질리언", zoe: "조이", zyra: "자이라",
};

let list = [];
/** The champion table of the engine: `{ id, key, name, roles, … }`, the index is the id. */
export function setChampions(champions) { list = champions; }

/** The English name, which the AI and the stored files use. */
export const champName = (id) => list[id]?.name ?? "?";
const inLang = (c) => (getLang() === "ko" && KO[c.key]) || c.name;
/** The name to show. */
export const champText = (id) => (list[id] ? inLang(list[id]) : "?");
/** The same for a name from the engine; one it does not know stays as it is. */
export const champTextOf = (name) => {
  const c = list.find((x) => x.name === name);
  return c ? inLang(c) : name;
};
/** In the order of the alphabet that is shown. */
export const sortChampions = (champs) => (getLang() === "ko" ? [...champs].sort((a, b) => inLang(a).localeCompare(inLang(b), "ko")) : champs);

// ---------------------------------------------------------------- search

const FIRST = [..."ㄱㄲㄴㄷㄸㄹㅁㅂㅃㅅㅆㅇㅈㅉㅊㅋㅌㅍㅎ"];
const VOWEL = [..."ㅏㅐㅑㅒㅓㅔㅕㅖㅗㅘㅙㅚㅛㅜㅝㅞㅟㅠㅡㅢㅣ"];
const LAST = ["", ..."ㄱㄲㄳㄴㄵㄶㄷㄹㄺㄻㄼㄽㄾㄿㅀㅁㅂㅄㅅㅆㅇㅈㅊㅋㅌㅍㅎ"];
const letters = (s, all) => [...s].map((ch) => {
  const n = ch.charCodeAt(0) - 0xac00;
  if (n < 0 || n >= 11172) return ch;
  return FIRST[Math.floor(n / 588)] + (all ? VOWEL[Math.floor(n / 28) % 21] + LAST[n % 28] : "");
}).join("");
const plain = (s) => s.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");

/**
 * Whether `query` finds the champion: by the English or the Korean name in either language, by first consonants (ㄹㅅ: 리 신), and while a
 * syllable is still being typed (날 on the way to 나르).
 */
export function findsChampion(c, query) {
  const q = plain(query);
  if (!q) return !query.trim();
  const ko = plain(KO[c.key] ?? "");
  if (plain(c.name).includes(q) || c.key.includes(q)) return true;
  return /^[ㄱ-ㅎ]+$/.test(q) ? letters(ko, false).includes(q) : /[가-힣ㅏ-ㅣ]/.test(q) && letters(ko, true).includes(letters(q, true));
}

/** For the AI, when it answers in Korean: the Korean names of the champions in `context`. */
export function withKoreanNames(context) {
  if (getLang() !== "ko") return context;
  const text = JSON.stringify(context);
  return { ...context, champion_names_ko: Object.fromEntries(list.filter((c) => KO[c.key] && text.includes(JSON.stringify(c.name))).map((c) => [c.name, KO[c.key]])) };
}

/** The Korean names of the champions that `text` names in English, for a translation into Korean. */
export function koreanNamesIn(text) {
  const named = (name) => new RegExp(`(?<!\\p{L})${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?!\\p{L})`, "u").test(text);
  return Object.fromEntries(list.filter((c) => KO[c.key] && text.includes(c.name) && named(c.name)).map((c) => [c.name, KO[c.key]]));
}

// ---------------------------------------------------------------- what a team has played

/**
 * In how many games a team has played a champion, in any role: `{ all, now }`, the second by players of its last games.
 * `h`: `pool` with `{ champ, champion, role, player, games }` and `roster` with `{ player, role, games, recent }`.
 */
export function gamesWith(h, id) {
  const former = new Set(h.roster.filter((p) => !p.recent).map((p) => p.player));
  const of = h.pool.filter((c) => c.champ === id);
  const sum = (list) => list.reduce((n, c) => n + c.games, 0);
  return { all: sum(of), now: sum(of.filter((c) => !former.has(c.player))) };
}

const playedText = (c) => `${c.champ == null ? c.champion : champText(c.champ)} ${c.games}`;

/** `[role, player, note, champions]` for every player, by role, present players first. */
function playedRows(h) {
  return ROLES.flatMap((role) => h.roster.filter((p) => p.role === role).map((p, i, all) => ({
    role, player: p.player, recent: p.recent, first: i === 0,
    note: [all.length > 1 ? t("games_n", { n: p.games }) : "", p.recent ? "" : t("pl_former")].filter(Boolean).join(" · "),
    champions: h.pool.filter((c) => c.role === role && c.player === p.player),
  })));
}
export const playedReport = (h) => playedRows(h).map((r) => [t(r.role), [r.player, r.note].filter(Boolean).join(" · "), r.champions.map(playedText).join(", ")]);

/** A line per player: the champions with the number of games. `gone`: ids that are no longer available. */
export function playedHtml(h, gone = new Set()) {
  return playedRows(h).map((r) => {
    const champs = r.champions.map((c) => {
      const off = gone.has(c.champ);
      return `<span class="${c.games > 1 ? "often" : ""}${off ? " gone" : ""}"${off ? ` title="${esc(t("pl_gone"))}"` : ""}>${off ? "<s>" : ""}${esc(playedText(c))}${off ? "</s>" : ""}</span>`;
    }).join(" ");
    return `<div class="played${r.recent ? "" : " former"}${r.first ? " first" : ""}"><div class="role">${r.first ? esc(t(r.role)) : ""}<span class="muted">${esc(r.player)}${r.note ? `<br>${esc(r.note)}` : ""}</span></div><div class="list">${champs}</div></div>`;
  }).join("");
}

const MAX_BANS = 8;
const banText = (b) => `${b.champ == null ? b.champion : champText(b.champ)} ${b.games}`;

/** The bans of a team and against it, where the games record their drafts (GRID): empty otherwise. */
export function bansHtml(h) {
  if (!h.drafts) return "";
  const line = (label, list) => `<div class="played bans"><div class="role">${esc(label)}</div><div class="list">${list.slice(0, MAX_BANS).map((b) => `<span class="${b.games > 1 ? "often" : ""}">${esc(banText(b))}</span>`).join(" ") || "—"}</div></div>`;
  return line(t("bans_by", { n: h.drafts }), h.bans) + line(t("bans_against"), h.bans_against);
}
export const bansReport = (h) => (h.drafts ? [[t("rep_bans"), t("bans_by", { n: h.drafts }), h.bans.slice(0, MAX_BANS).map(banText).join(", ")], [t("rep_bans"), t("bans_against"), h.bans_against.slice(0, MAX_BANS).map(banText).join(", ")]] : []);
