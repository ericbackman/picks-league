// The slate promises two things: the points on a posted card are what a pick
// scores, and a league whose fetch failed is asked again.
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Env } from "../src/discord";
import { Store } from "../src/store";
import { postSlate, runTick } from "../src/tick";
import { asD1, FakeD1 } from "./helpers/fake-d1";

const DAY = "2026-11-02";
let db: FakeD1;
let store: Store;
let env: Env;
let ml: { home: number; away: number };
let down: Set<string>;
let start: string;
const START_NEXT_DAY = "2026-11-04T00:00:00Z";
let asked: string[];
let posts: string[];

const leagueOf = (url: string) =>
  url.includes("the-odds-api.com") ? (url.includes("basketball_nba") ? "nba" : "nhl") : null;
const feed = (league: string) => [
  {
    id: `${league}1`,
    commence_time: start,
    home_team: "Toronto",
    away_team: "Boston",
    bookmakers: [
      {
        key: "b",
        markets: [
          { key: "h2h", outcomes: [{ name: "Toronto", price: ml.home }, { name: "Boston", price: ml.away }] },
        ],
      },
    ],
  },
];

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-11-02T17:00:00Z")); // 12:00 ET, past the slate hour
  db = new FakeD1(readFileSync("migrations/0001_init.sql", "utf8"));
  store = new Store(asD1(db));
  env = { DB: asD1(db), DISCORD_TOKEN: "t", DISCORD_APPLICATION_ID: "a", DISCORD_PUBLIC_KEY: "k", GUILD_ID: "g", ODDS_API_KEY: "k" } as unknown as Env;
  await store.setSetting("channel_id", "c1");
  await store.setSetting("leagues", "nba nhl");
  ml = { home: 100, away: 100 };
  down = new Set();
  start = "2026-11-03T00:00:00Z";
  asked = [];
  posts = [];
  vi.stubGlobal("fetch", async (input: string | URL, init?: RequestInit) => {
    const url = String(input);
    const league = leagueOf(url);
    if (league) {
      asked.push(league);
      if (down.has(league)) return new Response("no", { status: 503 });
      return Response.json(feed(league));
    }
    posts.push(String(init?.body ?? ""));
    return Response.json({ id: `m${posts.length}` });
  });
  for (const m of ["log", "error", "warn"] as const) vi.spyOn(console, m).mockImplementation(() => {});
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const row = async (league: string) => (await store.gamesForDay(DAY)).find((g) => g.league === league)!;

it("keeps the odds on a posted card when the slate runs again", async () => {
  await postSlate(env, store, "c1", DAY);
  expect((await row("nba")).home_ml).toBe(100);
  ml = { home: -300, away: 250 };
  await postSlate(env, store, "c1", DAY);
  const g = await row("nba");
  expect([g.home_ml, g.away_ml]).toEqual([100, 100]);
});

it("still refreshes the odds of a game whose card never posted", async () => {
  await postSlate(env, store, "c1", DAY);
  db.query("UPDATE games SET message_id = NULL WHERE league = 'nba'");
  ml = { home: -300, away: 250 };
  await postSlate(env, store, "c1", DAY);
  expect((await row("nba")).home_ml).toBe(-300);
});

it("retries only the league that failed, then marks the day done", async () => {
  down.add("nhl");
  await runTick(env);
  expect(await store.getSetting("last_slate_day")).not.toBe(DAY);
  expect((await store.gamesForDay(DAY)).map((g) => g.league)).toEqual(["nba"]);
  down.clear();
  asked = [];
  await postSlate(env, store, "c1", DAY, true);
  expect(asked).toEqual(["nhl"]);
  expect((await store.gamesForDay(DAY)).every((g) => g.message_id)).toBe(true);
  expect(await store.getSetting("last_slate_day")).toBe(DAY);
});

it("does not call a day empty when every league failed", async () => {
  down = new Set(["nba", "nhl"]);
  await runTick(env);
  expect(await store.getSetting("last_slate_day")).toBeNull();
});

it("moves a rescheduled game to its new day and keeps its card and picks", async () => {
  await postSlate(env, store, "c1", DAY);
  await store.recordPick("nba1", "u1", "Cole", "away");
  const card = (await row("nba")).message_id;
  start = START_NEXT_DAY;
  vi.setSystemTime(new Date("2026-11-03T17:00:00Z"));
  posts = [];
  await postSlate(env, store, "c1", "2026-11-03");
  expect(await store.gamesForDay(DAY)).toEqual([]);
  const moved = (await store.gamesForDay("2026-11-03")).find((g) => g.league === "nba")!;
  expect(moved.message_id).toBe(card);
  expect((await store.picksForGame("nba1")).map((p) => p.user_id)).toContain("u1");
  expect(posts.filter((p) => p.includes("moved to Tuesday, November 3"))).toHaveLength(2); // one per league
});
