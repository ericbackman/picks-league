// Grading against a source or a Discord that refuses for a while: nothing is lost,
// the sweep is repeated, and a refused card edit is made later.
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Env } from "../src/discord";
import worker from "../src/index";
import { Store } from "../src/store";
import { runTick } from "../src/tick";
import { asD1, FakeD1 } from "./helpers/fake-d1";

const DAY = "2026-11-01";
let db: FakeD1;
let store: Store;
let env: Env;
let sourceDown: boolean;
let discordDown: boolean;
let calls: string[];

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-11-02T11:05:00Z")); // 6:05 ET, the default grading hour
  db = new FakeD1(readFileSync("migrations/0001_init.sql", "utf8"));
  store = new Store(asD1(db));
  env = { DB: asD1(db), DISCORD_TOKEN: "t", DISCORD_APPLICATION_ID: "a", DISCORD_PUBLIC_KEY: "k", ODDS_API_KEY: "k" } as unknown as Env;
  await store.setSetting("channel_id", "c1");
  await store.setSetting("last_slate_day", "2026-11-02");
  db.query(
    "INSERT INTO games(game_id, league, day, away, home, away_name, home_name, start_utc, message_id) " +
      "VALUES('g1','nba',?,'Boston','Toronto','Boston','Toronto','2026-11-02T00:00:00Z','card1')",
    DAY
  );
  await store.recordPick("g1", "u1", "Cole", "home");
  sourceDown = discordDown = false;
  calls = [];
  vi.stubGlobal("fetch", async (input: string | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.includes("the-odds-api.com")) {
      if (sourceDown) return new Response("no", { status: 503 });
      return Response.json([
        { id: "g1", commence_time: "2026-11-02T00:00:00Z", home_team: "Toronto", away_team: "Boston", completed: true,
          scores: [{ name: "Toronto", score: "110" }, { name: "Boston", score: "100" }] },
      ]);
    }
    calls.push(`${init?.method} ${url.split("/v10")[1]}`);
    // 403 rather than 5xx: rest() retries a 5xx with real waits.
    if (discordDown && init?.method !== "POST") return new Response("no", { status: 403 });
    if (init?.method === "DELETE") return new Response(null, { status: 204 });
    return Response.json({ id: "m1" });
  });
  for (const m of ["log", "error", "warn"] as const) vi.spyOn(console, m).mockImplementation(() => {});
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("leaves the grading slot open after a failed results request", async () => {
  sourceDown = true;
  await runTick(env);
  expect(await store.getSetting("last_grade_slot")).toBeNull();
  expect((await store.game("g1"))?.winner).toBeNull();
});

it("records the grading slot once the results came in", async () => {
  sourceDown = true;
  await runTick(env);
  sourceDown = false;
  await runTick(env);
  expect(await store.game("g1")).toMatchObject({ winner: "home", graded: 1 });
  expect(await store.getSetting("last_grade_slot")).toBe("2026-11-02T06");
});

it("edits a card Discord refused on a later tick, outside the grading hours, and then stops", async () => {
  discordDown = true;
  await runTick(env);
  expect((await store.game("g1"))?.graded).toBe(1);
  discordDown = false;
  calls = [];
  vi.setSystemTime(new Date("2026-11-02T15:00:00Z"));
  await runTick(env);
  expect(calls).toEqual(["PATCH /channels/c1/messages/card1"]);
  calls = [];
  await runTick(env);
  expect(calls).toEqual([]);
});

it("/forgetme keeps track of a DM card Discord would not delete", async () => {
  const keys = (await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"])) as CryptoKeyPair;
  const hex = (b: ArrayBuffer) => Buffer.from(b).toString("hex");
  env.DISCORD_PUBLIC_KEY = hex((await crypto.subtle.exportKey("raw", keys.publicKey)) as ArrayBuffer);
  await store.claimDmCard("u1", DAY, "dm1");
  await store.finalizeDmCard("u1", DAY, "dmcard");
  const confirm = async () => {
    const body = JSON.stringify({ type: 3, data: { custom_id: "forget:confirm" }, user: { id: "u1" } });
    const signature = hex(await crypto.subtle.sign("Ed25519", keys.privateKey, new TextEncoder().encode("1" + body)));
    const request = new Request("https://x/interactions", {
      method: "POST", body, headers: { "X-Signature-Ed25519": signature, "X-Signature-Timestamp": "1" },
    });
    const ctx = { waitUntil: () => {} } as unknown as ExecutionContext;
    return ((await (await worker.fetch(request, env, ctx)).json()) as any).data.content as string;
  };
  discordDown = true;
  expect(await confirm()).toContain("would not delete 1 pick card");
  expect(await store.picksForGame("g1")).toEqual([]);
  expect(await store.dmCardsForUser("u1")).toHaveLength(1);
  discordDown = false;
  expect(await confirm()).not.toContain("would not delete");
  expect(await store.dmCardsForUser("u1")).toEqual([]);
});
