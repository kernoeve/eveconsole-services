// The calls behind comments, shared documents and reports. All of them need a signed-in character:
// what is public here is public to everyone signed in, not to the web.

import { Hono, type Context } from "hono";
import { standingOf } from "./access";
import { requireKey } from "./auth";
import { tellChanged } from "./chat-hub";
import { forgetAllOf } from "./chat-messages";
import {
  addContent, commentsOn, countsFor, editContent, listContent, liveContent, moveContent, removeAllOf, removeContent,
  shownComment, shownDocument, shownListed, subjectCounts, type ContentRow, type ContentType, type MayEdit,
} from "./content";
import { countToday } from "./db";
import { limits, type AppEnv } from "./env";
import { Tree } from "./folders";
import { fail, pageSize, readJson, secondsToNextUtcDay } from "./http";
import { iconsOf, linkIcon, setLinkIcon } from "./link-icons";
import { addReaction, hasReaction, isEmoji, MOST_REACTIONS, reactionsTo, removeReaction, removeReactionsOf } from "./reactions";
import { addReport, REPORT_REASONS, type ReportReason } from "./reports";
import {
  BROWSABLE, clean, commentBody, DOCUMENT_TYPES, documentBody, documentTitle, pageAddress, parseSubject, refused, SUBJECT_KINDS,
  subjectOf, subjectsOf, tagsOf, type DocumentType, type Subject,
} from "./text";

const ID = /^[0-9a-f]{32}$/;
const MAX_BODY = 1_000_000;
const MAX_SUBJECTS = 20;

export const community = new Hono<AppEnv>();
community.use("*", requireKey);

const notFound = (c: Context<AppEnv>) => fail(c, 404, "not_found", "That is not there, or has been removed.");

function overLimit(c: Context<AppEnv>, message: string) {
  c.header("Retry-After", String(secondsToNextUtcDay()));
  return fail(c, 429, "daily_limit", message);
}

/** The caller's own live piece of one of these types. Anybody else's reads as not there. */
async function own(c: Context<AppEnv>, ...types: ContentType[]): Promise<ContentRow | null> {
  const id = c.req.param("id") ?? "";
  if (!ID.test(id)) return null;
  const row = await liveContent(c.env.DB, id);
  return row && types.includes(row.type) && row.character_id === c.get("caller").characterId ? row : null;
}

const isDocument = (type: string): type is DocumentType => (DOCUMENT_TYPES as readonly string[]).includes(type);

/** Which of these the caller may change: their own, and others' in a folder that is written together.
 *  The folders are read only when one of the pieces needs them. */
async function editor(c: Context<AppEnv>, rows: ContentRow[]): Promise<MayEdit> {
  const me = c.get("caller").characterId;
  if (!rows.some((r) => r.folder_id !== null && r.character_id !== me)) return (r) => r.character_id === me;
  const [tree, who] = await Promise.all([Tree.read(c.env.DB), standingOf(c)]);
  return (r) => r.character_id === me || tree.mayEdit(r.folder_id, who);
}

const reactions = async (c: Context<AppEnv>, row: ContentRow) => (await reactionsTo(c.env.DB, [row.id], c.get("caller").characterId)).get(row.id)!;

const shownOne = async (c: Context<AppEnv>, row: ContentRow) => {
  const [mayEdit, those] = await Promise.all([editor(c, [row]), reactions(c, row)]);
  return shownDocument(row, c.get("caller").characterId, mayEdit, those);
};
const oneComment = async (c: Context<AppEnv>, row: ContentRow) => shownComment(row, c.get("caller").characterId, await reactions(c, row));

interface Refusal { status: 400 | 403; error: string; message: string }

/** The folder a document was sent for, or why it may not go there. What is already there may stay,
 *  whatever has been decided about the folder since. */
async function folderFor(c: Context<AppEnv>, type: string, sent: unknown, now: string | null): Promise<string | null | Refusal> {
  if (sent === undefined || sent === now) return now;
  if (sent === null) return null;
  if (!BROWSABLE.includes(type)) return { status: 400, error: "bad_folder", message: "Only articles and links go in folders." };
  const tree = await Tree.read(c.env.DB);
  if (typeof sent !== "string" || !tree.get(sent)) return { status: 400, error: "bad_folder", message: "That folder is not there." };
  return tree.mayAdd(sent, await standingOf(c)) ? sent : { status: 403, error: "folder_closed", message: "You may not add to that folder." };
}

const kept = (v: string | null | Refusal): v is Refusal => typeof v === "object" && v !== null;

// ── What has anything ────────────────────────────────────────────────────────

community.get("/subjects/:kind", async (c) => {
  const kind = c.req.param("kind");
  if (!(SUBJECT_KINDS as readonly string[]).includes(kind)) return fail(c, 400, "bad_subject", "That is not a kind of subject.");
  return c.json({ kind, subjects: await subjectCounts(c.env.DB, kind) });
});

// ── Comments ─────────────────────────────────────────────────────────────────

community.get("/comments", async (c) => {
  const subject = parseSubject(c.req.query("subject"));
  if (!subject) return fail(c, 400, "bad_subject", "Send subject as kind:id, such as type:587.");
  const page = await commentsOn(c.env.DB, subject, pageSize(c.req.query("limit"), 50, 100), c.req.query("cursor"));
  const reader = c.get("caller").characterId;
  const [counts, those] = await Promise.all([countsFor(c.env.DB, subject), reactionsTo(c.env.DB, page.rows.map((r) => r.id), reader)]);
  return c.json({
    subject,
    counts,
    comments: page.rows.map((r) => shownComment(r, reader, those.get(r.id)!)),
    nextCursor: page.nextCursor,
  });
});

community.post("/comments", async (c) => {
  const cap = limits(c.env), caller = c.get("caller");
  const sent = await readJson(c, MAX_BODY);
  const asked = sent?.subject as Subject | undefined;
  const subject = subjectOf(asked?.kind, asked?.id);
  if (!sent || !subject) return fail(c, 400, "bad_subject", "Send subject with its kind and id.");
  const body = commentBody(sent.body, cap);
  if (refused(body)) return fail(c, 400, body.error, body.message);

  if (!await countToday(c.env.DB, caller.characterId, "comment", cap.maxCommentsPerDay))
    return overLimit(c, `At most ${cap.maxCommentsPerDay} comments a day.`);

  const id = await addContent(c.env.DB, caller.characterId, { type: "comment", title: "", body, tags: [], subjects: [subject] });
  return c.json(await oneComment(c, (await liveContent(c.env.DB, id))!), 201);
});

community.put("/comments/:id", async (c) => {
  const cap = limits(c.env), caller = c.get("caller");
  const row = await own(c, "comment");
  if (!row) return notFound(c);
  const sent = await readJson(c, MAX_BODY);
  const body = commentBody(sent?.body, cap);
  if (refused(body)) return fail(c, 400, body.error, body.message);
  if (body === row.body) return c.json(await oneComment(c, row));

  if (!await countToday(c.env.DB, caller.characterId, "edit", cap.maxEditsPerDay))
    return overLimit(c, `At most ${cap.maxEditsPerDay} edits a day.`);
  if (!await editContent(c.env.DB, row, { title: "", body, tags: [], subjects: JSON.parse(row.subjects) as Subject[] }))
    return fail(c, 409, "changed", "This was changed somewhere else. Load it again.");
  return c.json(await oneComment(c, (await liveContent(c.env.DB, row.id))!));
});

community.delete("/comments/:id", async (c) => {
  const row = await own(c, "comment");
  if (!row) return notFound(c);
  await removeContent(c.env.DB, row.id, "author");
  return c.json({ removed: 1 });
});

// ── Articles, fits and layouts ───────────────────────────────────────────────

community.get("/documents", async (c) => {
  const caller = c.get("caller");
  const type = c.req.query("type");
  if (type !== undefined && !isDocument(type)) return fail(c, 400, "bad_request", "That is not a type of document.");
  const asked = c.req.query("subject");
  const subject = asked === undefined ? null : parseSubject(asked);
  if (asked !== undefined && !subject) return fail(c, 400, "bad_subject", "Send subject as kind:id, such as type:587.");
  const author = c.req.query("author");
  const authorId = author === undefined ? null : author === "me" ? caller.characterId : Number(author);
  if (authorId !== null && (!Number.isInteger(authorId) || authorId <= 0)) return fail(c, 400, "bad_request", "That is not a character id.");

  const folderId = c.req.query("folder");
  if (folderId !== undefined && !ID.test(folderId)) return fail(c, 400, "bad_folder", "That is not a folder's id.");

  const page = await listContent(c.env.DB, {
    types: type ? [type] : [...DOCUMENT_TYPES], folderId, browsable: c.req.query("browsable") === "true",
    subject, authorId, tag: c.req.query("tag"), text: c.req.query("q")?.slice(0, 100),
  }, pageSize(c.req.query("limit"), 50, 100), c.req.query("cursor"));
  const [mayEdit, icons] = await Promise.all([editor(c, page.rows), iconsOf(c.env.DB, page.rows)]);
  return c.json({ documents: page.rows.map((r) => shownListed(r, caller.characterId, mayEdit)), nextCursor: page.nextCursor, icons });
});

community.get("/documents/:id", async (c) => {
  const id = c.req.param("id");
  const row = ID.test(id) ? await liveContent(c.env.DB, id) : null;
  return row && row.type !== "comment" ? c.json(await shownOne(c, row)) : notFound(c);
});

/** What a document's title, text, tags and subjects come to, or why not. */
function documentParts(c: Context<AppEnv>, type: DocumentType, sent: Record<string, unknown>) {
  const title = documentTitle(sent.title);
  if (refused(title)) return title;
  const body = documentBody(type, sent.body, limits(c.env), c.env.IMAGE_HOST);
  if (refused(body)) return body;
  const tags = tagsOf(sent.tags);
  if (!tags) return { error: "bad_tags", message: "At most 8 tags, of up to 30 characters." };
  const subjects = subjectsOf(sent.subjects, MAX_SUBJECTS);
  if (!subjects) return { error: "bad_subject", message: `At most ${MAX_SUBJECTS} subjects, each with its kind and id.` };
  const url = type === "link" ? pageAddress(sent.url) : null;
  if (refused(url)) return url;
  return { title, body, tags, subjects, url };
}

community.post("/documents", async (c) => {
  const cap = limits(c.env), caller = c.get("caller");
  const sent = await readJson(c, MAX_BODY);
  if (!sent || typeof sent.type !== "string" || !isDocument(sent.type))
    return fail(c, 400, "bad_request", `Send type as one of ${DOCUMENT_TYPES.join(", ")}.`);
  const type = sent.type;
  const parts = documentParts(c, type, sent);
  if (refused(parts)) return fail(c, 400, parts.error, parts.message);
  const folderId = await folderFor(c, type, sent.folderId, null);
  if (kept(folderId)) return fail(c, folderId.status, folderId.error, folderId.message);

  if (!await countToday(c.env.DB, caller.characterId, "document", cap.maxDocumentsPerDay))
    return overLimit(c, `At most ${cap.maxDocumentsPerDay} shared documents a day.`);
  const id = await addContent(c.env.DB, caller.characterId, { type, ...parts, folderId });
  return c.json(await shownOne(c, (await liveContent(c.env.DB, id))!), 201);
});

community.put("/documents/:id", async (c) => {
  const cap = limits(c.env), caller = c.get("caller");
  const id = c.req.param("id");
  const row = ID.test(id) ? await liveContent(c.env.DB, id) : null;
  if (!row || row.type === "comment" || !(await editor(c, [row]))(row)) return notFound(c);
  const sent = await readJson(c, MAX_BODY);
  if (!sent) return fail(c, 400, "bad_request", "Send the document.");
  const parts = documentParts(c, row.type as DocumentType, sent);
  if (refused(parts)) return fail(c, 400, parts.error, parts.message);
  if (sent.version !== row.version) return fail(c, 409, "changed", "This was changed somewhere else. Load it again.");
  const folderId = await folderFor(c, row.type, sent.folderId, row.folder_id);
  if (kept(folderId)) return fail(c, folderId.status, folderId.error, folderId.message);
  // Where it is belongs to whoever wrote it, and to the admins: others here are asked to help with
  // the words.
  if (folderId !== row.folder_id && row.character_id !== caller.characterId && !(await standingOf(c)).admin)
    return fail(c, 403, "folder_closed", "Only its author or an admin can move it.");

  if (!await countToday(c.env.DB, caller.characterId, "edit", cap.maxEditsPerDay))
    return overLimit(c, `At most ${cap.maxEditsPerDay} edits a day.`);
  if (!await editContent(c.env.DB, row, { ...parts, folderId }, caller.characterId)) return fail(c, 409, "changed", "This was changed somewhere else. Load it again.");
  return c.json(await shownOne(c, (await liveContent(c.env.DB, row.id))!));
});

/** Moves it to another folder, or out of them with null, and changes nothing else about it. */
community.put("/documents/:id/folder", async (c) => {
  const id = c.req.param("id");
  const row = ID.test(id) ? await liveContent(c.env.DB, id) : null;
  if (!row || row.type === "comment") return notFound(c);
  if (row.character_id !== c.get("caller").characterId && !(await standingOf(c)).admin) return notFound(c);
  const sent = await readJson(c, 1000);
  if (sent?.folderId === undefined) return fail(c, 400, "bad_request", "Send folderId, or null for none.");
  const folderId = await folderFor(c, row.type, sent.folderId, row.folder_id);
  if (kept(folderId)) return fail(c, folderId.status, folderId.error, folderId.message);
  await moveContent(c.env.DB, id, folderId);
  return c.json(await shownOne(c, (await liveContent(c.env.DB, id))!));
});

/** Sets the picture a link is listed with, or with null takes it away. Its words and version stay. */
community.put("/documents/:id/icon", async (c) => {
  const cap = limits(c.env);
  const id = c.req.param("id");
  const row = ID.test(id) ? await liveContent(c.env.DB, id) : null;
  if (!row || row.type !== "link" || !(await editor(c, [row]))(row)) return notFound(c);
  const sent = await readJson(c, 20_000);
  const icon = sent?.icon === null ? null : linkIcon(sent?.icon);
  if (icon === null && sent?.icon !== null) return fail(c, 400, "bad_icon", "Send icon: a PNG of at most 64 by 64 and 8,000 bytes, in base64, or null for none.");
  if (!await countToday(c.env.DB, c.get("caller").characterId, "edit", cap.maxEditsPerDay))
    return overLimit(c, `At most ${cap.maxEditsPerDay} edits a day.`);
  await setLinkIcon(c.env.DB, id, icon);
  return c.json(await shownOne(c, (await liveContent(c.env.DB, id))!));
});

community.delete("/documents/:id", async (c) => {
  const row = await own(c, ...DOCUMENT_TYPES);
  if (!row) return notFound(c);
  await removeContent(c.env.DB, row.id, "author");
  return c.json({ removed: 1 });
});

// ── Everything of mine, and reports ──────────────────────────────────────────

community.delete("/content/mine", async (c) => {
  const me = c.get("caller").characterId;
  await removeReactionsOf(c.env.DB, me);
  const removed = await removeAllOf(c.env.DB, me, "author"), said = await forgetAllOf(c.env.DB, c.env.IMAGES, me);
  // ⚠️ Everybody connected asks again after this, so not as often as somebody likes: the rest find out within the hour.
  if (said > 0 && await countToday(c.env.DB, me, "chat-forget", 5)) await tellChanged(c.env);
  return c.json({ removed: removed + said });
});

/** Puts one emoji to a comment or a document, or takes the caller's own back. */
community.put("/content/:id/reactions", async (c) => {
  const cap = limits(c.env), me = c.get("caller").characterId;
  const id = c.req.param("id");
  const row = ID.test(id) ? await liveContent(c.env.DB, id) : null;
  if (!row) return notFound(c);
  const sent = await readJson(c, 1000);
  if (!isEmoji(sent?.emoji) || typeof sent.on !== "boolean") return fail(c, 400, "bad_reaction", "Send emoji, which is one emoji, and on.");
  if (!sent.on) await removeReaction(c.env.DB, id, me, sent.emoji);
  else if (!await hasReaction(c.env.DB, id, me, sent.emoji)) {
    if (!await countToday(c.env.DB, me, "reaction", cap.maxReactionsPerDay)) return overLimit(c, `At most ${cap.maxReactionsPerDay} reactions a day.`);
    if (!await addReaction(c.env.DB, id, me, sent.emoji)) return fail(c, 400, "too_many_reactions", `At most ${MOST_REACTIONS} reactions to one post.`);
  }
  return c.json({ reactions: await reactions(c, row) });
});

community.post("/content/:id/report", async (c) => {
  const cap = limits(c.env), caller = c.get("caller");
  const id = c.req.param("id");
  const row = ID.test(id) ? await liveContent(c.env.DB, id) : null;
  if (!row) return notFound(c);
  if (row.character_id === caller.characterId) return fail(c, 400, "own_content", "This is yours: you can delete it.");
  const sent = await readJson(c, 10_000);
  if (typeof sent?.reason !== "string" || !(REPORT_REASONS as readonly string[]).includes(sent.reason))
    return fail(c, 400, "bad_request", `Send reason as one of ${REPORT_REASONS.join(", ")}.`);
  const note = typeof sent.note === "string" ? clean(sent.note).slice(0, 1000) : "";

  if (!await countToday(c.env.DB, caller.characterId, "report", cap.maxReportsPerDay))
    return overLimit(c, `At most ${cap.maxReportsPerDay} reports a day.`);
  await addReport(c.env.DB, id, row.version, caller.characterId, sent.reason as ReportReason, note);
  return c.json({ reported: true });
});
