import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { env } from "cloudflare:test";
import { ADMIN, affiliations, API, ASKED, bearer, call, CALLED, claimsFor, DESCRIBED, jwt, signedIn } from "./helpers";
import { purgeIcons } from "../src/link-icons";

const MEMBERS_ONLY = { SIGN_IN: undefined };
const refusal = async (r: Response) => [r.status, (await r.json<any>()).error];

const ask = (headers: object, method: string, path: string, body?: unknown, settings = {}) =>
  call(`${API}/v1/${path}`, { method, headers: headers as Record<string, string>, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }, settings);
const send = (key: string, method: string, path: string, body?: unknown, settings = {}) => ask(bearer(key), method, path, body, settings);
const signIn = async (id: number, settings: object) =>
  call(`${API}/v1/auth/eve`, { method: "POST", body: JSON.stringify({ accessToken: await jwt(claimsFor(id)) }) }, settings);

const signInAs = async (id: number) => (await signIn(id, {})).json<{ key: string }>();

const setMembers = async (group: string, ...members: [string, number][]) => {
  const r = await ask(ADMIN, "PUT", `groups/${group}`, { name: "x", members: members.map(([kind, id]) => ({ kind, id })) });
  expect(r.status).toBe(200);
};
const folder = async (over: object) => {
  const r = await ask(ADMIN, "POST", "folders", over);
  expect(r.status).toBe(201);
  return r.json<any>();
};
const article = (over: object = {}) => ({ type: "article", title: "Mining", body: "Rocks.", ...over });
const post = async (key: string, over: object = {}) => {
  const r = await send(key, "POST", "documents", article(over));
  expect(r.status).toBe(201);
  return r.json<any>();
};

beforeEach(async () => {
  await env.DB.batch(["group_members", "folders", "post_days"].map((t) => env.DB.prepare(`DELETE FROM ${t}`)));
  await env.DB.prepare(`DELETE FROM groups WHERE id NOT IN ('admins', 'members')`).run();
  await env.DB.prepare(`UPDATE content SET folder_id = NULL`).run();
  affiliations.clear();
  ASKED.count = 0;
  ASKED.down = false;
});

describe("who may sign in", () => {
  it("says what the server is to anyone, and not who is on its list", async () => {
    expect(await (await call(`${API}/v1/server`)).json()).toEqual({ name: "EVE Console", version: env.SERVICE_VERSION, protocol: 1, eveClientId: "test-client", open: true, relay: true });
    expect((await (await call(`${API}/v1/server`, {}, { ...MEMBERS_ONLY, SERVER_NAME: undefined })).json<any>())).toMatchObject({ name: "api.test", open: false });
  });

  it("is for members only unless the setting says everyone, in that word", async () => {
    for (const SIGN_IN of [undefined, "", "true", "Everyone", "members"]) expect(await refusal(await signIn(21001, { SIGN_IN }))).toEqual([403, "not_member"]);
    expect(await env.DB.prepare(`SELECT 1 FROM characters WHERE character_id = 21001`).first()).toBeNull();

    await setMembers("members", ["character", 21001]);
    expect((await signIn(21001, MEMBERS_ONLY)).status).toBe(200);
    expect(ASKED.count).toBe(0);   // Nobody's corporation matters here, so EVE is not asked.
  });

  it("a corporation or alliance on the list means who is in it now", async () => {
    await setMembers("members", ["corporation", 98000001], ["alliance", 99000001]);
    affiliations.set(21010, [98000001]).set(21011, [98000002, 99000001]).set(21012, [98000003, 99000002]);
    expect((await signIn(21010, MEMBERS_ONLY)).status).toBe(200);
    const { key } = await (await signIn(21011, MEMBERS_ONLY)).json<{ key: string }>();
    expect(await refusal(await signIn(21012, MEMBERS_ONLY))).toEqual([403, "not_member"]);

    expect((await send(key, "GET", "me", undefined, MEMBERS_ONLY)).status).toBe(200);
    const asked = ASKED.count;
    affiliations.set(21011, [98000002]);
    expect((await send(key, "GET", "me", undefined, MEMBERS_ONLY)).status).toBe(200);   // Asked within the hour.
    expect(ASKED.count).toBe(asked);

    const back = (hours: number) => env.DB.prepare(`UPDATE characters SET affiliation_at = ?1 WHERE character_id = 21011`).bind(new Date(Date.now() - hours * 3_600_000).toISOString()).run();
    await back(2);
    expect(await refusal(await send(key, "GET", "comments?subject=type:587", undefined, MEMBERS_ONLY))).toEqual([403, "not_member"]);
    const { key: second } = await signInAs(21011);
    expect((await send(second, "POST", "auth/sign-out", undefined, MEMBERS_ONLY)).status).toBe(200);   // Leaving is always allowed.
    affiliations.set(21011, [98000001]);   // Back again: the same key works.
    await back(2);
    expect((await send(key, "GET", "me", undefined, MEMBERS_ONLY)).status).toBe(200);
  });

  it("goes by yesterday's answer while EVE is down, and by no older one", async () => {
    await setMembers("members", ["corporation", 98000001], ["character", 21021]);
    affiliations.set(21020, [98000001]);
    const { key } = await (await signIn(21020, MEMBERS_ONLY)).json<{ key: string }>();
    await send(key, "GET", "me", undefined, MEMBERS_ONLY);
    ASKED.down = true;
    const aged = (hours: number) => env.DB.prepare(`UPDATE characters SET affiliation_at = ?1 WHERE character_id = 21020`).bind(new Date(Date.now() - hours * 3_600_000).toISOString()).run();
    await aged(20);
    expect((await send(key, "GET", "me", undefined, MEMBERS_ONLY)).status).toBe(200);
    await aged(30);
    expect(await refusal(await send(key, "GET", "subjects/type", undefined, MEMBERS_ONLY))).toEqual([502, "eve_unavailable"]);
    expect(await refusal(await signIn(21022, MEMBERS_ONLY))).toEqual([502, "eve_unavailable"]);
    expect((await signIn(21021, MEMBERS_ONLY)).status).toBe(200);   // On the list by name.
  });
});

describe("admins and groups", () => {
  it("an admin is named in the settings or on the list, and nobody else can touch either", async () => {
    const owner = await signedIn(21101), second = await signedIn(21102), other = await signedIn(21103);
    const settings = { ADMIN_CHARACTERS: "5, 21101" };
    expect((await (await send(owner, "GET", "me", undefined, settings)).json<any>()).admin).toBe(true);
    expect((await (await send(owner, "GET", "me")).json<any>()).admin).toBe(false);

    const put = { members: [{ kind: "character", id: 21102 }] };
    expect(await refusal(await send(other, "PUT", "groups/admins", put, settings))).toEqual([403, "not_admin"]);
    expect(await refusal(await send(other, "GET", "groups", undefined, settings))).toEqual([403, "not_admin"]);
    expect((await call(`${API}/v1/groups`)).status).toBe(401);
    expect((await send(owner, "PUT", "groups/admins", put, settings)).status).toBe(200);
    expect((await (await send(second, "GET", "me", undefined, settings)).json<any>()).admin).toBe(true);

    // The admin tool's calls are theirs too, and to anybody else are not there.
    expect((await send(second, "GET", "admin/stats", undefined, settings)).status).toBe(200);
    expect((await send(other, "GET", "admin/stats", undefined, settings)).status).toBe(404);
    const log = await (await send(second, "GET", "admin/log", undefined, settings)).json<any>();
    expect([log.log[0].action, log.log[0].byName]).toEqual(["group", "Pilot 21101"]);
  });

  it("a corporation can be a member and never an admin", async () => {
    expect(await refusal(await ask(ADMIN, "PUT", "groups/admins", { members: [{ kind: "corporation", id: 98000001 }] }))).toEqual([400, "bad_request"]);
    await setMembers("members", ["corporation", 98000001]);
    const listed = (await (await ask(ADMIN, "GET", "groups")).json<any>()).groups;
    expect(listed).toEqual([
      { id: "admins", name: "Admins", builtIn: true, members: [] },
      { id: "members", name: "Members", builtIn: true, members: [{ kind: "corporation", id: 98000001 }] },
    ]);
  });

  it("makes, changes and deletes a group, but not one a folder names", async () => {
    const made = await (await ask(ADMIN, "POST", "groups", { name: " Leadership ", members: [{ kind: "character", id: 7 }, { kind: "character", id: 7 }] })).json<any>();
    expect([made.name, made.builtIn, made.members.length]).toEqual(["Leadership", false, 1]);
    const named = await folder({ name: "Doctrine", add: "groups", groups: [made.id] });
    expect(named.groups).toEqual([{ id: made.id, name: "Leadership" }]);
    expect(await refusal(await ask(ADMIN, "DELETE", `groups/${made.id}`))).toEqual([409, "in_use"]);
    expect((await ask(ADMIN, "PUT", `folders/${named.id}`, { add: "admins" })).status).toBe(200);
    expect((await ask(ADMIN, "DELETE", `groups/${made.id}`)).status).toBe(200);
    expect(await refusal(await ask(ADMIN, "DELETE", "groups/members"))).toEqual([409, "in_use"]);
    expect(await refusal(await ask(ADMIN, "DELETE", `groups/${made.id}`))).toEqual([404, "not_found"]);
    expect(await refusal(await ask(ADMIN, "PUT", `groups/${made.id}`, { name: "x", members: [] }))).toEqual([404, "not_found"]);
    for (const bad of [{}, { name: "" }, { name: "x", members: [{ kind: "faction", id: 1 }] }, { name: "x", members: [{ kind: "character", id: -1 }] }])
      expect(await refusal(await ask(ADMIN, "POST", "groups", bad))).toEqual([400, "bad_request"]);
  });
});

describe("folders", () => {
  it("only an admin makes, changes or deletes one, and everyone sees them", async () => {
    const key = await signedIn(21201);
    const made = await folder({ name: "Guides", add: "everyone" });
    expect(await refusal(await send(key, "POST", "folders", { name: "Mine" }))).toEqual([403, "not_admin"]);
    expect(await refusal(await send(key, "PUT", `folders/${made.id}`, { name: "Mine" }))).toEqual([403, "not_admin"]);
    expect(await refusal(await send(key, "DELETE", `folders/${made.id}`))).toEqual([403, "not_admin"]);
    const seen = await (await send(key, "GET", "folders")).json<any>();
    expect([seen.mayManage, seen.folders.map((f: any) => f.name)]).toEqual([false, ["Guides"]]);
  });

  it("the root is for admins, and so is a folder in it that says nothing", async () => {
    const key = await signedIn(21202);
    const quiet = await folder({ name: "EVE Console guides" });
    expect([quiet.add, quiet.own.add, quiet.mayAdd]).toEqual(["admins", null, true]);
    expect((await (await send(key, "GET", "folders")).json<any>()).folders[0].mayAdd).toBe(false);
    expect(await refusal(await send(key, "POST", "documents", article({ folderId: quiet.id })))).toEqual([403, "folder_closed"]);
  });

  it("goes by the folder above until it says otherwise, and moving it changes what that is", async () => {
    const key = await signedIn(21203);
    const open = await folder({ name: "Open", add: "everyone" }), closed = await folder({ name: "Closed", add: "admins" });
    const inside = await folder({ name: "Inside", parentId: open.id });
    expect([inside.add, inside.own.add]).toEqual(["everyone", null]);
    const doc = await post(key, { folderId: inside.id });
    expect(doc.folderId).toBe(inside.id);

    const moved = await (await ask(ADMIN, "PUT", `folders/${inside.id}`, { parentId: closed.id })).json<any>();
    expect([moved.add, moved.name, moved.documents]).toEqual(["admins", "Inside", 1]);
    expect(await refusal(await send(key, "POST", "documents", article({ folderId: inside.id })))).toEqual([403, "folder_closed"]);
    // What is in it stays, and its author can still change it.
    expect((await send(key, "PUT", `documents/${doc.id}`, article({ title: "Again", version: 1, folderId: inside.id }))).status).toBe(200);
  });

  it("a folder for a group is for whoever is in the group", async () => {
    const leader = await signedIn(21204), pilot = await signedIn(21205), ally = await signedIn(21206);
    affiliations.set(21206, [98000009, 99000009]);
    const group = await (await ask(ADMIN, "POST", "groups", { name: "Leadership", members: [{ kind: "character", id: 21204 }, { kind: "alliance", id: 99000009 }] })).json<any>();
    const { id } = await folder({ name: "Orders", add: "groups", groups: [group.id] });
    expect((await post(leader, { folderId: id })).folderId).toBe(id);
    expect((await post(ally, { folderId: id })).folderId).toBe(id);
    expect(await refusal(await send(pilot, "POST", "documents", article({ folderId: id })))).toEqual([403, "folder_closed"]);
    expect((await (await send(pilot, "GET", "folders")).json<any>()).folders[0]).toMatchObject({ mayAdd: false, add: "groups", groups: [{ name: "Leadership" }], documents: 2 });
    expect((await (await send(pilot, "GET", `documents?folder=${id}`)).json<any>()).documents.length).toBe(2);   // Reading is for everyone.
  });

  it("is deleted only when empty, and refuses to go inside itself or too deep", async () => {
    const key = await signedIn(21207);
    const top = await folder({ name: "Top", add: "everyone" }), under = await folder({ name: "Under", parentId: top.id });
    expect(await refusal(await ask(ADMIN, "DELETE", `folders/${top.id}`))).toEqual([409, "not_empty"]);
    expect(await refusal(await ask(ADMIN, "PUT", `folders/${top.id}`, { parentId: under.id }))).toEqual([400, "bad_request"]);
    expect(await refusal(await ask(ADMIN, "PUT", `folders/${top.id}`, { parentId: top.id }))).toEqual([400, "bad_request"]);

    const doc = await post(key, { folderId: under.id });
    expect(await refusal(await ask(ADMIN, "DELETE", `folders/${under.id}`))).toEqual([409, "not_empty"]);
    await send(key, "DELETE", `documents/${doc.id}`);
    expect((await ask(ADMIN, "DELETE", `folders/${under.id}`)).status).toBe(200);
    expect(await refusal(await ask(ADMIN, "DELETE", `folders/${under.id}`))).toEqual([404, "not_found"]);
    expect(await refusal(await ask(ADMIN, "PUT", `folders/${under.id}`, {}))).toEqual([404, "not_found"]);

    let parentId = top.id;
    for (let level = 2; level <= 8; level++) parentId = (await folder({ name: `Level ${level}`, parentId })).id;
    expect(await refusal(await ask(ADMIN, "POST", "folders", { name: "Level 9", parentId }))).toEqual([400, "bad_request"]);
    const other = await folder({ name: "Other" });
    expect(await refusal(await ask(ADMIN, "PUT", `folders/${top.id}`, { parentId: other.id }))).toEqual([400, "bad_request"]);

    for (const bad of [{}, { name: " " }, { name: "x".repeat(81) }, { name: "x", add: "nobody" }, { name: "x", add: "groups" }, { name: "x", add: "groups", groups: ["f".repeat(32)] }, { name: "x", parentId: "f".repeat(32) }, { name: "x", position: 1.5 }, { name: "x", sharedEdit: 1 }])
      expect(await refusal(await ask(ADMIN, "POST", "folders", bad))).toEqual([400, "bad_request"]);
  });

  it("lists what is in one folder, in any, or in none", async () => {
    const key = await signedIn(21208);
    const a = await folder({ name: "A", add: "everyone" }), b = await folder({ name: "B", add: "everyone" });
    const one = await post(key, { title: "One", folderId: a.id }), two = await post(key, { title: "Two", folderId: b.id });
    await post(key, { title: "Loose" });
    const titles = async (query: string) => (await (await send(key, "GET", `documents?author=me&${query}`)).json<any>()).documents.map((d: any) => d.title).sort();
    expect(await titles(`folder=${a.id}`)).toEqual(["One"]);
    expect(await titles("browsable=true")).toEqual(["One", "Two"]);
    expect(await titles("browsable=true&q=tw")).toEqual(["Two"]);
    expect(await titles("")).toEqual(["Loose", "One", "Two"]);
    expect(await refusal(await send(key, "GET", "documents?folder=x"))).toEqual([400, "bad_folder"]);

    const moved = await (await send(key, "PUT", `documents/${one.id}/folder`, { folderId: b.id })).json<any>();
    expect([moved.folderId, moved.version]).toEqual([b.id, 1]);
    expect((await (await send(key, "PUT", `documents/${two.id}/folder`, { folderId: null })).json<any>()).folderId).toBeNull();
    expect(await titles("browsable=true")).toEqual(["One"]);
  });

  it("holds articles and links, and nothing else", async () => {
    const key = await signedIn(21209);
    const { id } = await folder({ name: "F", add: "everyone" });
    expect(await refusal(await send(key, "POST", "documents", { type: "fit", title: "x", body: "[Rifter, x]", folderId: id }))).toEqual([400, "bad_folder"]);
    expect(await refusal(await send(key, "POST", "documents", article({ folderId: "f".repeat(32) })))).toEqual([400, "bad_folder"]);
    expect(await refusal(await send(key, "POST", "documents", article({ folderId: 5 })))).toEqual([400, "bad_folder"]);
  });

  it("others can change an article only where the folder is written together, and never move it", async () => {
    const author = await signedIn(21210), helper = await signedIn(21211), admin = await signedIn(21212);
    const settings = { ADMIN_CHARACTERS: "21212" };
    const f = await folder({ name: "Wiki", add: "everyone" }), g = await folder({ name: "Else", add: "everyone" });
    const doc = await post(author, { folderId: f.id });
    const edit = { title: "Better", body: "Helped.", version: 1 };
    expect(await refusal(await send(helper, "PUT", `documents/${doc.id}`, edit))).toEqual([404, "not_found"]);
    expect((await (await send(helper, "GET", `documents/${doc.id}`)).json<any>()).mayEdit).toBe(false);

    await ask(ADMIN, "PUT", `folders/${f.id}`, { sharedEdit: true });
    expect((await (await send(helper, "GET", `documents?folder=${f.id}`)).json<any>()).documents[0].mayEdit).toBe(true);
    expect(await refusal(await send(helper, "PUT", `documents/${doc.id}`, { ...edit, folderId: g.id }))).toEqual([403, "folder_closed"]);
    expect(await refusal(await send(helper, "PUT", `documents/${doc.id}`, { ...edit, folderId: null }))).toEqual([403, "folder_closed"]);
    const now = await (await send(helper, "PUT", `documents/${doc.id}`, edit)).json<any>();
    expect([now.body, now.author.name, now.editedBy.name, now.mine, now.folderId]).toEqual(["Helped.", "Pilot 21210", "Pilot 21211", false, f.id]);

    expect(await refusal(await send(helper, "DELETE", `documents/${doc.id}`))).toEqual([404, "not_found"]);
    expect(await refusal(await send(helper, "PUT", `documents/${doc.id}/folder`, { folderId: g.id }))).toEqual([404, "not_found"]);
    expect((await (await send(admin, "PUT", `documents/${doc.id}/folder`, { folderId: g.id }, settings)).json<any>()).folderId).toBe(g.id);
    expect((await (await send(author, "PUT", `documents/${doc.id}`, { ...edit, version: 2 })).json<any>()).editedBy).toBeNull();
  });
});

describe("articles on other sites", () => {
  const link = (over: object = {}) => ({ type: "link", title: "Mining guide", body: "", url: "https://guides.example.com/Mining", subjects: [{ kind: "type", id: 587 }], ...over });

  it("keeps the address, a title and a few words, and is listed beside the rest", async () => {
    const key = await signedIn(21301);
    const { id: folderId } = await folder({ name: "F", add: "everyone" });
    const made = await (await send(key, "POST", "documents", link({ folderId, body: "Start here." }))).json<any>();
    expect([made.type, made.url, made.excerpt, made.folderId]).toEqual(["link", "https://guides.example.com/Mining", "Start here.", folderId]);
    expect((await (await send(key, "GET", "documents?subject=type:587&author=me")).json<any>()).documents.map((d: any) => d.id)).toEqual([made.id]);

    const edited = await (await send(key, "PUT", `documents/${made.id}`, { ...link({ url: "http://other.example.org/a?b=c#d" }), version: 1 })).json<any>();
    expect([edited.url, edited.folderId, edited.subjects.length]).toEqual(["http://other.example.org/a?b=c#d", folderId, 1]);
    const kept = await (await ask(ADMIN, "GET", `admin/content/${made.id}`)).json<any>();
    expect(kept.versions[0].url).toBe("https://guides.example.com/Mining");
  });

  it("refuses an address that is not a page on the web", async () => {
    const key = await signedIn(21302);
    for (const url of [undefined, "", "guides", "javascript:alert(1)", "file:///c:/x", "ftp://a.example.com", "https://localhost/", "https://127.0.0.1/", "https://[::1]/", "http://2130706433/", "https://router.local/",
      "https://user:pw@example.com/", "https://example.com:8080/", "https://nas/", "https://a b.com/", `https://example.com/${"x".repeat(2000)}`])
      expect([url, ...await refusal(await send(key, "POST", "documents", link({ url })))]).toEqual([url, 400, "bad_address"]);
    expect((await (await send(key, "POST", "documents", article({ url: "https://example.com/" }))).json<any>()).url).toBeNull();
  });
});

describe("the icons of the sites links go to", () => {
  const png = (side: number, extra = 0) => {
    const chunk = (name: string, data: number[]) => [0, 0, data.length >> 8, data.length & 255, ...[...name].map((ch) => ch.charCodeAt(0)), ...data, 0, 0, 0, 0];
    return btoa(String.fromCharCode(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
      ...chunk("IHDR", [0, 0, 0, side, 0, 0, 0, side, 8, 6, 0, 0, 0]), ...chunk("IDAT", Array(1 + extra).fill(7)), ...chunk("IEND", [])));
  };
  const link = (url: string) => ({ type: "link", title: "Guide", body: "", url });
  const list = async (key: string) => (await send(key, "GET", "documents?author=me")).json<any>();

  it("are listed with their links, one site's once, and go with the address", async () => {
    const key = await signedIn(21401), other = await signedIn(21402);
    const ids: string[] = [];
    for (const page of ["a", "b", "c"]) ids.push((await (await send(key, "POST", "documents", link(`https://videos.example.com/${page}`))).json<any>()).id);
    expect((await list(key)).icons).toEqual({});
    for (const id of ids.slice(0, 2)) expect((await (await send(key, "PUT", `documents/${id}/icon`, { icon: png(32) })).json<any>()).version).toBe(1);

    const listed = await list(key);
    const iconOf = (id: string) => listed.documents.find((d: any) => d.id === id).icon;
    expect(iconOf(ids[0])).toBe(iconOf(ids[1]));
    expect(iconOf(ids[2])).toBeNull();
    expect(listed.icons).toEqual({ [iconOf(ids[0])]: png(32) });

    // The same page with other words keeps it; another page does not, and neither does null.
    expect((await (await send(key, "PUT", `documents/${ids[0]}`, { ...link("https://videos.example.com/a"), title: "Again", version: 1 })).json<any>()).icon).toBe(iconOf(ids[0]));
    expect((await (await send(key, "PUT", `documents/${ids[0]}`, { ...link("https://else.example.com/a"), version: 2 })).json<any>()).icon).toBeNull();
    expect((await (await send(key, "PUT", `documents/${ids[1]}/icon`, { icon: null })).json<any>()).icon).toBeNull();
    expect(await refusal(await send(other, "PUT", `documents/${ids[1]}/icon`, { icon: png(32) }))).toEqual([404, "not_found"]);

    await purgeIcons(env.DB);
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM link_icons").first<{ n: number }>())!.n).toBe(0);
  });

  it("are small PNGs of links, and nothing else", async () => {
    const key = await signedIn(21403);
    const { id } = await (await send(key, "POST", "documents", link("https://videos.example.com/x"))).json<any>();
    for (const icon of [undefined, "", 7, "not base64!", btoa("<svg onload=alert(1)>"), png(65), png(32, 9000), "A".repeat(17_000)])
      expect([typeof icon, ...await refusal(await send(key, "PUT", `documents/${id}/icon`, { icon }))]).toEqual([typeof icon, 400, "bad_icon"]);
    const words = await (await send(key, "POST", "documents", article({}))).json<any>();
    expect(await refusal(await send(key, "PUT", `documents/${words.id}/icon`, { icon: png(32) }))).toEqual([404, "not_found"]);
  });
});

describe("one address for everything", () => {
  it("answers calls as well as pictures where the two share a name", async () => {
    const settings = { IMAGE_HOST: "api.test" };
    expect((await call(`${API}/v1/server`, {}, settings)).status).toBe(200);
    expect((await call(`${API}/${"0".repeat(32)}.png`, {}, settings)).status).toBe(404);
  });
});

afterAll(() => {
  const here = DESCRIBED.filter((d) => /\/v1\/(server|folders|groups)|\/(folder|icon)$/.test(d));
  expect(here.filter((d) => !CALLED.has(d)), "calls in openapi.yaml no test makes").toEqual([]);
});
