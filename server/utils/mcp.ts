// The tools an assistant gets when Mahonia is added as a connector.
//
// Two capabilities already exist and nothing here mints a third. A SHARE CODE is the
// read capability: whoever holds a share link can read that list, and the read tools
// take the code (or the whole link) and hand back what the share page shows, as data
// or as Markdown, plus the catalog. An EDIT LINK is the write capability: the token in
// its fragment is what the edit endpoints already take as a bearer, and the write tools
// take the link as an argument, hash the token the same way (server/utils/editAuth) and
// reach the same repo functions. An assistant holding an edit link is in the position a
// person holding one is in, no more. It travels in the JSON-RPC body and never in a
// query string, and nothing here logs it.
//
// The third credential is the ACCOUNT: an access token the connector sends as an
// Authorization header (server/utils/accessTokens.ts), read or read-and-write. Gear
// belongs to an account, not a link, so the My Gear tools take only that. And a token
// is its owner on the lists the account has CLAIMED: every tool that takes edit_link
// also takes share_code instead, which opens the list only when the token's account
// holds it (listHashFor; write tools want a write token). The edit link stays the way
// to share editing with someone else, and lifecycle actions (delete, publish, rotate,
// restore, claim) are not tools at all. See the account section near the end.
//
// The protocol layer (JSON-RPC over one HTTP endpoint) is server/routes/mcp.post.ts;
// this file is the tools, so they can be tested as functions and read as a list.

import type { H3Event } from "h3";
import { listToMarkdown } from "../../shared/exporters/markdown";
import { exportSections } from "../../shared/exporters/rows";
import { colorKeyForName } from "../../shared/categories";
import { uid } from "../../shared/id";
import { editLinkPath, normalizeShareCode } from "../../shared/links";
import { isCatalogId, isSerialId, MAX_BAG_NAME_LEN, MAX_VARIANT_LEN, MAX_BAGS, MAX_CATALOG_ID, MAX_FOLDER_NAME_LEN, MAX_FOLDERS, MAX_GEAR_TYPE_LEN, MAX_ITEM_NAME_LEN, MAX_ITEM_NOTE_LEN, MAX_ITEMS, MAX_TITLE_LEN, normalizeCalendarDate, type Op } from "../../shared/ops";
import { carrierName, personName } from "../../shared/people";
import { effectivePlacements, planBags, sortedBags, type BagPlan } from "../../shared/bags";
import { dayClimbs, parseProfile } from "../../shared/profile";
import { tidyText } from "../../shared/tidyText";
import type { VaultEntry } from "../../shared/vault";
import { CANONICAL_ORIGIN } from "../../shared/site";
import { CLEARS_WITH_LINK, normalizeTrailUrl } from "../../shared/trailLink";
import { dayLabel } from "../../shared/tripDay";
import { DOC_KINDS, normalizePlan, PLAN_STATUSES, SEGMENT_KINDS, type TripPlan } from "../../shared/plan";
import { BAG_KINDS, UNITS, WEIGHT_SOURCES, type Bag, type BagKind, type Classification, type Folder, type Item, type ListData, type ListSnapshot, type Unit } from "../../shared/types";
import { computeTotals, effectiveClassification, itemDisplayName, nextSortOrder } from "../../shared/weights";
import type { ItemPatch } from "../../shared/ops";
import { catalogRowsById, productVariants, searchCatalog } from "./catalog";
import { backfillVaultFromClaims, claimedEditHash, claimedListSummaries, claimLists } from "./claimRepo";
import { addListMember, listMemberEmails, MAX_LIST_MEMBERS, removeListMember } from "./listMembers";
import { deferPush, NOTIFY_BODY_MAX, NOTIFY_TITLE_MAX, parseNotice, pushNotice, pushPlanChange } from "./push";
import { accessTokenFrom, resolveAccessToken, type AccessScope } from "./accessTokens";
import { useAccountDb, useCatalogDb, useVaultDb, type Db } from "./db";
import { applyOpsByEditHash, createList, getByEditHash, getPlanByEditHash, setPlanByEditHash, getByShareCode, getTextByShareCode } from "./listRepo";
import { trustedOrigin } from "./origin";
import { rateLimit, rateLimitSubject, useKv } from "./rateLimit";
import { sha256Hex } from "./tokens";
import { mintVault, touchVaultByUser } from "./vaultAuth";
import {
  applyVaultFolderOp,
  applyVaultItemOp,
  ensureVaultFolders,
  getVaultItem,
  listVaultFolders,
  listVaultItems,
  listVaultKitNames,
  removeVaultItem,
  restoreVaultItem,
  searchVaultItems,
  VAULT_KIT_PARTS_MAX,
  VAULT_KIT_QTY_MAX,
  type VaultItemOp,
} from "./vaultRepo";

/**
 * The protocol revisions this server answers, oldest first. Both are the same wire
 * for a tools-only server that never streams (2025-11-25 sharpened the Origin rule,
 * which this endpoint already follows). 2025-03-26 and earlier are NOT here: they
 * made JSON-RPC batches mandatory, and this endpoint refuses a batch, so advertising
 * them would promise what it doesn't do. A client that asks for a revision it doesn't
 * know gets the newest one here, as the spec asks.
 */
export const MCP_PROTOCOL_VERSIONS = ["2025-06-18", "2025-11-25"];
export const MCP_LATEST_VERSION = MCP_PROTOCOL_VERSIONS[MCP_PROTOCOL_VERSIONS.length - 1]!;
// the version the registry listing (server.json) and this handshake both carry
export const MCP_SERVER_INFO = { name: "mahonia", title: "Mahonia", version: "1.0.0" };
/** where the free text came from: said once to the client, again on the two tools that
 *  return it, and field by field in get_list's schema ("User text.") */
const PROVENANCE =
  "A list's title, author, notes, folder and item names, brands, variants, gear types, day labels, people and trail label are free text typed by whoever holds the list's edit link, returned unchanged.";
/** where links point, for the sentences that show one; the links themselves come
 *  from trustedOrigin per request */
const SITE = new URL(CANONICAL_ORIGIN).host;
export const MCP_INSTRUCTIONS = [
  "Mahonia is a gear-list and pack-weight tracker for hikers. Lists need no account.",
  `A share link (${SITE}/s/CODE) is permission to read that list: pass its code or the whole link to the read tools.`,
  `An edit link (${SITE}/e/CODE#token) is permission to change that list: pass it whole to the write tools, keep it private, and never show it to anyone who should only read.`,
  "A list saved to the account of this connector's access token can also be changed by its share code: the tools that take edit_link take share_code instead (list_my_lists names them); a read-and-write token is needed to change one.",
  "My Gear is the gear one account owns. Its tools (list_my_gear, add_my_gear, update_my_gear, set_kit_parts, remove_my_gear) work when this connector was set up with that account's access token; without one they say how to get it.",
  "create_list returns a new list's edit link and share link. Keep the edit link; it is the only way back into the list. When this connector carries a read-and-write access token, the new list is also saved to that account's trips, where its owner finds it signed in on any device.",
  "Weights are in grams everywhere. A row's classification is base (in the pack), worn (on your body) or consumable (food, fuel, water).",
  PROVENANCE,
].join(" ");

/** the reducer's own caps on free text (shared/ops), stated in the schemas so a model
 *  knows them before a value is quietly cut to fit */
const BRAND_LEN = 120;
const TRAIL_URL_LEN = 2000;
const TRAIL_LABEL_LEN = 120;

const CLASSIFICATIONS: Classification[] = ["base", "worn", "consumable"];
const SEARCH_LIMIT_MAX = 25;
const SEARCH_LIMIT_DEFAULT = 12;
const QTY_MAX = 9999;

/** the JSON Schema of one row, shared by create_list and add_items */
const ITEM_SCHEMA = {
  type: "object",
  properties: {
    name: { type: "string", minLength: 1, maxLength: MAX_ITEM_NAME_LEN, description: "The product or item name. Required." },
    brand: { type: "string", maxLength: BRAND_LEN, description: "The maker, when known." },
    variant: { type: "string", maxLength: BRAND_LEN, description: "Size, length or configuration that changes the weight, such as Long or 20F." },
    gear_type: { type: "string", maxLength: MAX_GEAR_TYPE_LEN, description: "What kind of thing it is: Tent, Quilt, Trail runners." },
    weight_g: { type: "number", minimum: 0, description: "Weight of ONE unit, in grams. Omit when unknown; the list keeps working without it, and a row with a catalog_id takes the catalog's cited weight." },
    qty: { type: "integer", minimum: 1, maximum: QTY_MAX, description: "How many. Default 1." },
    classification: { type: "string", enum: CLASSIFICATIONS, description: "base, worn or consumable. Omit to follow the folder's default." },
    worn_qty: { type: "integer", minimum: 0, description: "Of qty, how many are worn rather than carried (three pairs of socks, one on your feet). For a row that is entirely worn, set classification to worn instead." },
    note: { type: "string", maxLength: MAX_ITEM_NOTE_LEN, description: "A short free-text note on the row." },
    kcal: { type: "integer", minimum: 0, description: "Calories per unit, for food." },
    needs_cooking: { type: "boolean", description: "Food to cook on this trip. Each unit assumes one boil for a rough fuel estimate; no quantity or weight changes." },
    catalog_id: { type: "integer", minimum: 1, maximum: MAX_CATALOG_ID, description: "A catalog row id from search_catalog. The row takes the catalog's brand, name, variant, gear type and cited weight, and follows catalog corrections; a weight_g given as well is kept as your own figure." },
    folder: { type: "string", maxLength: MAX_FOLDER_NAME_LEN, description: "The folder to put it in, by name. Created when the list has no folder of that name." },
  },
  required: ["name"],
} as const;

const SHARE_ARG = {
  type: "string",
  description: `The list's share code, or its share link (${SITE}/s/CODE). Not an edit link.`,
};
const EDIT_ARG = {
  type: "string",
  description: `The list's edit link, whole (${SITE}/e/CODE#token). The part after # is the write capability. Give this or share_code, not both.`,
};
/** the other way into a list, for its owner: see listHashFor */
const OWNER_SHARE_ARG = {
  type: "string",
  description: `Instead of edit_link: the list's share code or share link (${SITE}/s/CODE), for a list saved to the account of this connector's access token (list_my_lists names them).`,
};
/** the two ways into a list, spread into every tool that changes or privately reads one */
const LIST_ARGS = { edit_link: EDIT_ARG, share_code: OWNER_SHARE_ARG };
/** what every such tool's description ends with */
const TAKES_LIST = "Takes the list's edit link, or its share code when the list is saved to this connector's account.";

// ---- what the tools hand back ---------------------------------------------------
// The result shapes as JSON Schema (MCP's outputSchema), declared so a client that
// validates structured results can, and so the field set is documented where the tool
// is. "User text" marks a field somebody typed into the list; the rest is the server's.
// A stored number is declared `number`, not `integer`: the reducer rounds every one on
// the way in, but a read doesn't check, and a schema is a promise about what THIS code
// hands back, not about what the writer meant to store. `integer` is for figures this
// file computes. additionalProperties is left open on purpose, so a field added later
// doesn't fail a client that validated against the old listing; the test helper closes
// it, so a field added to a producer and not declared here fails the suite instead.

const USER_TEXT = "User text.";
const str = (description?: string) => ({ type: "string", ...(description ? { description } : {}) });
const nullable = (type: "string" | "number", description?: string) => ({ type: [type, "null"], ...(description ? { description } : {}) });
/** an object every one of whose fields is always present; the schemas that leave a
 *  field out sometimes (a kcal total, a day's label) list their `required` by hand */
const complete = (properties: Record<string, unknown>, description?: string) => ({
  type: "object",
  ...(description ? { description } : {}),
  properties,
  required: Object.keys(properties),
});

const UNIT_SCHEMA = { type: "string", enum: UNITS, description: "The unit the list displays in. Weights are in grams regardless." };

const TOTALS_SCHEMA = {
  type: "object",
  description: "Whole grams, summed over every row of the list.",
  properties: {
    base_g: { type: "integer", description: "In the pack, consumables aside." },
    worn_g: { type: "integer", description: "On your body." },
    consumable_g: { type: "integer", description: "Food, fuel, water." },
    carried_g: { type: "integer", description: "base_g plus consumable_g: what is on your back." },
    total_g: { type: "integer", description: "carried_g plus worn_g." },
    item_count: { type: "integer", description: "Rows, nested ones included." },
    kcal: { type: "number", description: "Only when a food row carries calories." },
  },
  required: ["base_g", "worn_g", "consumable_g", "carried_g", "total_g", "item_count"],
};

/** one row of get_list; a nested row is the same minus its own nesting */
const ROW_PROPS = {
  id: str("The row's id, the one pack_items and set_bags take."),
  name: str(`The product name, without brand or variant. ${USER_TEXT}`),
  display_name: str("Brand, name and variant joined, the way the list shows the row."),
  qty: { type: "number", description: "How many; weight_g is for one." },
  weight_g: { type: "number", description: "One unit, in grams to a tenth. 0 when the row has no weight." },
  classification: { type: "string", enum: CLASSIFICATIONS, description: "The row's own, or its folder's when it has none." },
  brand: str(USER_TEXT),
  variant: str(`Size, length or configuration. ${USER_TEXT}`),
  gear_type: str(`What kind of thing it is. ${USER_TEXT}`),
  worn_qty: { type: "number", description: "Of qty, how many are worn rather than carried." },
  note: str(USER_TEXT),
  kcal: { type: "number", description: "Calories per unit." },
  needs_cooking: { type: "boolean", description: "Food marked for cooking on this trip." },
  catalog_id: { type: "number", description: "The catalog row the item was picked from." },
  carried_by: str(`Who carries it. A nested row without one is carried by its parent's carrier. ${USER_TEXT}`),
  in_bags: {
    type: "array",
    description: "The bags this row travels in and how many of it each holds; absent when it is in none yet. A nested row with no bags of its own travels with its parent when the parent is whole in one bag, and is listed in that bag here.",
    items: complete({ bag: str(USER_TEXT), qty: { type: "integer" } }),
  },
  is_bag: str(`Present when this row is a bag itself (its weight is the bag's empty weight): that bag's name. ${USER_TEXT}`),
};
const ROW_REQUIRED = ["id", "name", "display_name", "qty", "weight_g", "classification"];
const NESTED_ROW = { type: "object", properties: ROW_PROPS, required: ROW_REQUIRED };
const ROW = {
  type: "object",
  properties: {
    ...ROW_PROPS,
    items: { type: "array", description: "Rows nested under this one. The parent's weight_g is its own, not the group's.", items: NESTED_ROW },
  },
  required: ROW_REQUIRED,
};

const DATES_SCHEMA = complete({ start: nullable("string", "YYYY-MM-DD."), end: nullable("string", "YYYY-MM-DD.") });
const TRAIL_SCHEMA = complete({
  url: nullable("string"),
  label: nullable("string", USER_TEXT),
  distance_m: nullable("number"),
  ascent_m: nullable("number"),
  descent_m: nullable("number"),
});

const BAG_KIND_SCHEMA = {
  type: "string",
  enum: BAG_KINDS,
  description: "checked (hold luggage), carry-on (the cabin bag), personal (the small under-seat item) or worn (on your body: the jacket you board in).",
};
const BAG_SUMMARY = complete({
  name: str(USER_TEXT),
  kind: BAG_KIND_SCHEMA,
  owner: nullable("string", `Whose bag, one of the list's people. ${USER_TEXT}`),
  row_id: nullable("string", "The row that is this bag; its weight is the empty weight."),
  empty_g: { type: "integer", description: "The bag's own weight, from its row; 0 without one." },
  contents_g: { type: "integer", description: "What is in it: each row's weight times the quantity placed here." },
  total_g: { type: "integer", description: "empty_g plus contents_g." },
  limit_kg: nullable("number", "The allowance the owner set for it."),
  over: { type: "boolean", description: "total_g is past limit_kg." },
  unweighed_rows: { type: "integer", description: "Rows in it with no weight yet, so total_g is a floor." },
  rows: { type: "integer", description: "Rows in it, counting each split share once." },
});

const LIST_OUTPUT = {
  type: "object",
  properties: {
    title: str(USER_TEXT),
    share_code: str("The list's share code, the read capability."),
    share_link: str("The list's share link."),
    unit: UNIT_SCHEMA,
    totals: TOTALS_SCHEMA,
    description: str(`The list's own notes. ${USER_TEXT}`),
    dates: DATES_SCHEMA,
    trail: TRAIL_SCHEMA,
    days: {
      type: "array",
      description: "The trip's days in order, when the owner has planned them.",
      items: {
        type: "object",
        properties: {
          day: str("Day 1; with trip dates, the weekday too: Saturday, Day 1."),
          label: str(`The owner's name for the day. ${USER_TEXT}`),
          distance_m: nullable("number"),
          ascent_m: nullable("number", "Typed by the owner, or read off the route's profile."),
        },
        required: ["day", "distance_m", "ascent_m"],
      },
    },
    people: { type: "array", items: str(USER_TEXT), description: "The people who carry the list's rows, when it names any." },
    bags: {
      type: "array",
      description: "The luggage, when the list has any: each bag's weight with what is in it, against its limit. Rows say which bag they are in with in_bags.",
      items: { type: "object" }, // BAG_SUMMARY, set below once it is declared
    },
    unpacked_rows: { type: "integer", description: "With bags: how many rows (nested ones included) still have some of their quantity in no bag." },
    author: str(USER_TEXT),
    truncated: {
      type: "object",
      description:
        "Present only when the list was too large to return whole, naming what was cut: notes (true: every row's note), rows (how many came off the end, nested rows counted), fields (which of description, days, trail and people went, only when the rest alone was too large). The totals still count every row. get_list_markdown holds about three times as many rows, without notes, and is cut the same way only past that.",
      properties: {
        notes: { type: "boolean" },
        rows: { type: "integer" },
        fields: { type: "array", items: { type: "string", enum: ["description", "days", "trail", "people"] } },
      },
    },
    folders: {
      type: "array",
      description: "In the list's order, each with its rows in order. A folder with no rows is left out; rows in no folder come last, under Unfiled.",
      items: complete({ name: str(USER_TEXT), items: { type: "array", items: ROW } }),
    },
  },
  required: ["title", "share_code", "share_link", "unit", "totals", "folders"],
};
(LIST_OUTPUT.properties.bags as { items: unknown }).items = BAG_SUMMARY;

const EDITED_ROW = {
  type: "object",
  properties: {
    id: str(),
    display_name: str(USER_TEXT),
    qty: { type: "integer" },
    folder: nullable("string", `Its folder, null when unfiled. ${USER_TEXT}`),
    in_bags: { type: "array", items: complete({ bag: str(USER_TEXT), qty: { type: "integer" } }) },
    bags_trimmed: { type: "boolean", description: "True when a smaller qty left less than its bags held: the shares were cut from the last bag back. Re-pack with pack_items if the split should be different." },
  },
  required: ["id", "display_name", "qty", "folder"],
};
const UPDATE_OUTPUT = complete({
  updated: { type: "array", items: EDITED_ROW },
  folders_made: { type: "array", items: str(USER_TEXT) },
  share_link: str(),
  totals: TOTALS_SCHEMA,
});
const REMOVE_OUTPUT = complete({
  removed: {
    type: "array",
    description: "Every row removed, a parent's nested rows included.",
    items: complete({ id: str(), display_name: str(USER_TEXT), nested_under: nullable("string", "The id of the removed parent it went with.") }),
  },
  missing: { type: "array", items: str(), description: "Ids the list doesn't have (already removed, or never there). Not an error, so a retried call is harmless." },
  share_link: str(),
  totals: TOTALS_SCHEMA,
});

// ---- the trip plan ----------------------------------------------------------------
const opt = (schema: Record<string, unknown>) => schema; // documents optional fields below
const PLACE_REF = { type: ["object", "null"], properties: { code: str("An IATA or station code: LAX, BKK."), name: str(USER_TEXT) } };
const SEGMENT = {
  type: "object",
  properties: {
    id: str("Stable within the plan; omit on set_plan to make a new one."),
    kind: { type: "string", enum: SEGMENT_KINDS },
    title: str(USER_TEXT),
    start: str("ISO 8601 with its UTC offset: 2026-11-22T09:00:00-08:00."),
    end: nullable("string", "ISO 8601 with offset, or null."),
    startTz: opt(str("IANA zone: America/Los_Angeles.")),
    endTz: opt(str("IANA zone: Asia/Seoul.")),
    from: PLACE_REF,
    to: PLACE_REF,
    carrier: str(USER_TEXT),
    number: str("Flight or train number: OZ203."),
    seats: { type: "array", items: complete({ person: str("A name, as typed."), seat: str() }) },
    confirmation: str("Booking reference."),
    bookedBy: str(USER_TEXT),
    status: { type: "string", enum: PLAN_STATUSES },
    note: str(USER_TEXT),
    lat: { type: "number", description: "kind stay: where it is; its nearby places (a place's stayId) are measured from here." },
    lng: { type: "number" },
    ownerOnly: { type: "boolean", description: "Owner only: hidden from the trip's members (add_list_member). Members never see it." },
    sortOrder: { type: "number" },
  },
  required: ["id", "kind", "title", "start", "end", "from", "to", "status", "sortOrder"],
};
const DOC = {
  type: "object",
  properties: {
    id: str("Stable within the plan; omit on set_plan to make a new one."),
    kind: { type: "string", enum: DOC_KINDS },
    title: str(USER_TEXT),
    person: str("Whose, by name."),
    fields: { type: "array", items: { type: "object", properties: { label: str(USER_TEXT), value: str(USER_TEXT), copy: { type: "boolean", description: "Offer a copy button." }, tel: { type: "boolean", description: "The value is a phone number: offer to call it." } }, required: ["label", "value", "copy"] } },
    qr: str("What a QR code encodes (its text), not an image."),
    lang: str("Language of the doc, e.g. th for an address shown to a driver."),
    note: str(USER_TEXT),
    body: str("kind article: the whole guide as one markdown text; line breaks and indentation are kept."),
    images: { type: "array", items: { type: "object", properties: { url: str("An http(s) image the app downloads."), caption: str(USER_TEXT) }, required: ["url"] }, description: "kind article: pictures, up to 20." },
    steps: {
      type: "array",
      description: "kind checklist: the steps in order, up to 100. Given on set_plan, the list replaces the doc's steps whole.",
      items: {
        type: "object",
        properties: { id: str("Stable within the doc; omit to make one."), label: str(USER_TEXT), path: str("Where: a menu path like MENU › Shooting › Format."), value: str("What to set there."), why: str(USER_TEXT), done: { type: "boolean" } },
        required: ["label"],
      },
    },
    ownerOnly: { type: "boolean", description: "Owner only: hidden from the trip's members (add_list_member). Members never see it." },
    sortOrder: { type: "number" },
  },
  required: ["id", "kind", "title", "fields", "sortOrder"],
};
const SPOT = {
  type: "object",
  properties: {
    id: str("Stable within the plan; omit on set_plan to make a new one."),
    name: str(USER_TEXT),
    nameEn: str(USER_TEXT),
    nameLocal: str("The name in the local script (e.g. Thai), to show a driver. " + USER_TEXT),
    group: str(USER_TEXT),
    note: str(USER_TEXT),
    lat: { type: "number" },
    lng: { type: "number" },
    photoUrl: str("An http(s) image the app downloads."),
    stayId: str("The id of a stay segment this place is near (a supermarket, a clinic). Without one, it is a place to see."),
    kind: { type: "string", enum: ["food", "shop", "convenience", "market", "medical"], description: "What a nearby place is." },
    has: { type: "array", items: { type: "string" }, maxItems: 40, description: "What it has, to search by need (e.g. 拖鞋, SIM)." },
    hasConfirmed: { type: "array", items: { type: "string" }, maxItems: 40, description: "The entries of has that were actually checked; the rest show as a guess." },
    visited: { type: "boolean" },
    ownerOnly: { type: "boolean", description: "Owner only: hidden from the trip's members (add_list_member). Members never see it." },
    sortOrder: { type: "number" },
  },
  required: ["id", "name", "visited", "sortOrder"],
};
const PLAN_SCHEMA = {
  type: "object",
  properties: {
    tz: str("The trip's home zone (IANA, e.g. Asia/Bangkok), when set."),
    segments: { type: "array", items: SEGMENT, description: "Flights, ground transport, stays and events, in sortOrder." },
    docs: { type: "array", items: DOC, description: "Things to show or copy at a counter: entry cards, SIMs, bookings, addresses." },
    places: { type: "array", items: SPOT, description: "Places worth seeing, and (with a stayId) places near a stay." },
  },
  required: ["segments", "docs", "places"],
};
const PLAN_OUTPUT = complete({
  plan: PLAN_SCHEMA,
  created: {
    type: "array",
    description: "On set_plan: the entries that had no id and were made, with the id they got, in the order given.",
    items: complete({ list: { type: "string", enum: ["segments", "docs", "places"] }, id: str(), title: str(USER_TEXT) }),
  },
  missing: { type: "array", items: str(), description: "On remove_plan_items: ids the plan doesn't have." },
});
// the input entries are the output shapes with nothing required but what makes one
const input = (schema: { properties: Record<string, unknown> }, required: string[]) => ({ type: "object", properties: schema.properties, required });

const PACK_OUTPUT = complete({
  bags: { type: "array", items: BAG_SUMMARY },
  unpacked_rows: { type: "integer", description: "Rows with some of their quantity in no bag." },
  share_link: str(),
});

/** one catalog row, in the two catalog tools' common fields */
const CATALOG_ROW = {
  id: { type: "integer", description: "The catalog row id, the one add_items and create_list take as catalog_id." },
  variant: nullable("string", "Size, length or rating; null on a product sold one way."),
  weight_g: { type: "number", description: "The cited weight in grams, to a tenth." },
  verified: { type: "boolean", description: "Whether the cited weight has been verified." },
  weight_source: { type: "string", enum: WEIGHT_SOURCES, description: "Where the weight comes from." },
  kcal: nullable("number", "Calories per unit, on food."),
};

const SEARCH_OUTPUT = complete({
  query: str("The query as searched: trimmed, at most 100 characters."),
  results: {
    type: "array",
    description: "Best first.",
    items: complete({
      ...CATALOG_ROW,
      brand: nullable("string"),
      name: str("The product name, without brand or variant."),
      display_name: str("Brand, name and variant joined."),
      gear_type: nullable("string", "What kind of thing it is: Tent, Quilt, Trail runners."),
      category: nullable("string", "The catalog's category: shelter, sleep, pack, and so on."),
    }),
  },
});

const PRODUCT_OUTPUT = complete({
  brand: nullable("string"),
  name: str("The product name, without brand or variant."),
  gear_type: nullable("string"),
  category: nullable("string"),
  variants: {
    type: "array",
    description: "Every active variant, in variant order.",
    items: complete({ ...CATALOG_ROW, source_url: nullable("string", "The page the weight was read from.") }),
  },
});

const CREATE_FIELDS = {
  title: str(USER_TEXT),
  edit_link: str("The write capability. Keep it; it is the only way back into the list."),
  share_link: str("The read capability, safe to pass on."),
  share_code: str(),
  folders: { type: "integer", description: "Folders made." },
  items: { type: "integer", description: "Rows made." },
  totals: TOTALS_SCHEMA,
  saved_to_account: { type: "boolean", description: "Whether the list was saved to the account of this connector's access token, so it shows among that account's trips." },
};
const CREATE_OUTPUT = {
  type: "object",
  properties: {
    ...CREATE_FIELDS,
    account_note: str("Present when the connector carried an access token but the list could not be saved to its account: why, and what to do."),
  },
  required: Object.keys(CREATE_FIELDS),
};

const ADD_OUTPUT = complete({
  added: { type: "integer", description: "Rows added." },
  folders_made: { type: "array", items: str(USER_TEXT), description: "Folders that didn't exist and were made for these rows." },
  share_link: str(),
  totals: TOTALS_SCHEMA,
  repeated: {
    type: "boolean",
    description: "True when this call repeated one made in the last ten minutes: nothing was added again, and the figures are that call's. Pass again: true to add the rows a second time.",
  },
});

const TRIP_OUTPUT = complete({
  title: str(USER_TEXT),
  unit: UNIT_SCHEMA,
  dates: { ...DATES_SCHEMA, type: ["object", "null"] },
  trail: { ...TRAIL_SCHEMA, type: ["object", "null"] },
  share_link: str(),
});

const MEMBERS_OUTPUT = complete({
  members: { type: "array", description: "Oldest first.", items: complete({ email: str("The email the member signs in with.") }) },
});
const NOTIFY_OUTPUT = complete({
  recipients: { type: "integer", description: "Accounts it was for: the trip's people chosen by to, minus this one." },
  delivered: { type: "integer", description: "Phones Apple accepted it for. 0 when nobody it was for has turned notifications on in the app." },
});
const MY_LISTS_OUTPUT = complete({
  lists: {
    type: "array",
    description: "Newest-edited first.",
    items: complete({
      share_code: str("What the list tools take as share_code."),
      share_link: str(),
      title: str(USER_TEXT),
      start_date: nullable("string", "YYYY-MM-DD"),
      end_date: nullable("string", "YYYY-MM-DD"),
      item_count: { type: "integer", description: "Rows on the list." },
      version: { type: "integer", description: "Moves on every change." },
      updated_at: str("ISO 8601."),
    }),
  },
});

// ---- My Gear ---------------------------------------------------------------------
// The account's own gear, reached with an access token in the Authorization header
// rather than a capability in the arguments (see the gear section at the end).

const GEAR_ROW = complete({
  id: { type: "integer", description: "The gear's id, for update_my_gear and remove_my_gear." },
  display_name: str(USER_TEXT),
  name: str(USER_TEXT),
  brand: nullable("string", USER_TEXT),
  variant: nullable("string", USER_TEXT),
  gear_type: nullable("string", USER_TEXT),
  weight_g: { type: "number", description: "One unit, in grams. 0 means not weighed yet. On a kit, the kit's total: its own weight plus its parts' that aren't removed." },
  kind: { type: "string", enum: ["piece", "kit"], description: "piece: one thing the owner has. kit: a named set of pieces, listed in parts." },
  own_weight_g: nullable("number", "A kit's own weight in grams (a pouch, a strap; usually 0), apart from its parts. Null on a piece."),
  parts: {
    type: "array",
    description: "A kit's parts, in the kit's order; empty on a piece. Each part is a piece of My Gear in its own right, filed in its own folder.",
    items: complete({
      id: { type: "integer", description: "The part's own gear id." },
      display_name: str(USER_TEXT),
      qty: { type: "integer", description: "How many of this piece the kit holds." },
      weight_g: { type: "number", description: "One unit of the part, in grams." },
      removed: { type: "boolean", description: "The part is put away: still listed, no longer counted in the kit's weight." },
    }),
  },
  in_kits: {
    type: "array",
    description: "The kits this piece is part of; empty when none, and on a kit.",
    items: complete({ id: { type: "integer" }, display_name: str(USER_TEXT) }),
  },
  classification: { type: ["string", "null"], enum: [...CLASSIFICATIONS, null] },
  kcal: nullable("number", "Calories per unit, for food."),
  note: nullable("string", USER_TEXT),
  price: nullable("number", "What it cost, in the currency's major unit (dollars, not cents)."),
  currency: nullable("string", "ISO 4217, when known."),
  product_url: nullable("string"),
  folder: nullable("string", USER_TEXT),
  times_used: { type: "integer", description: "How many lists it has been saved from." },
  last_used: str("ISO 8601."),
});
const GEAR_LIST_OUTPUT = complete({
  gear: { type: "array", items: GEAR_ROW },
  folders: { type: "array", items: str(USER_TEXT), description: "Every folder, in the owner's order, including empty ones." },
  total: { type: "integer", description: "How many rows matched, before offset and limit." },
  offset: { type: "integer" },
});
const GEAR_ADD_OUTPUT = complete({
  added: { type: "integer" },
  results: {
    type: "array",
    items: {
      type: "object",
      properties: {
        index: { type: "integer", description: "The row's position in the request." },
        status: { type: "string", enum: ["added", "already_have", "invalid", "full"] },
        item: GEAR_ROW,
      },
      required: ["index", "status"],
    },
  },
});
const GEAR_UPDATE_OUTPUT = complete({ item: GEAR_ROW });
const GEAR_REMOVE_OUTPUT = complete({
  id: { type: "integer" },
  status: { type: "string", enum: ["removed", "restored"] },
  in_kits: {
    type: "array",
    description: "The kits this piece is part of. A removed piece stops counting toward them; restoring it counts again.",
    items: complete({ id: { type: "integer" }, display_name: str(USER_TEXT) }),
  },
});

const GEAR_PAGE_MAX = 1000;
const GEAR_PAGE_DEFAULT = 300;
const GEAR_ADD_MAX = 50;
const GEAR_TEXT_LEN = 200;
const GEAR_SHORT_LEN = 120;
const GEAR_NOTE_LEN = 2000;

/** The fields of one piece of gear, as add_my_gear takes them; update_my_gear takes
 *  the same with null to clear. */
const gearFields = (clearable: boolean) => {
  const t = (type: string) => (clearable ? [type, "null"] : type);
  const clears = clearable ? " null clears it." : "";
  return {
    name: { type: "string", minLength: 1, maxLength: GEAR_TEXT_LEN, description: "The product or item name." },
    brand: { type: t("string"), maxLength: GEAR_SHORT_LEN, description: `The maker.${clears}` },
    variant: { type: t("string"), maxLength: GEAR_SHORT_LEN, description: `Size, length or configuration: Long, 20F.${clears}` },
    gear_type: { type: t("string"), maxLength: GEAR_SHORT_LEN, description: `What kind of thing it is: Tent, Quilt.${clears}` },
    weight_g: { type: "number", minimum: 0, description: "One unit, in grams. 0 marks it not weighed." },
    classification: { type: t("string"), enum: clearable ? [...CLASSIFICATIONS, null] : CLASSIFICATIONS, description: `base, worn or consumable.${clears}` },
    kcal: { type: t("integer"), minimum: 0, description: `Calories per unit, for food.${clears}` },
    note: { type: t("string"), maxLength: GEAR_NOTE_LEN, description: `A note about the gear itself.${clears}` },
    product_url: { type: t("string"), maxLength: TRAIL_URL_LEN, description: `The maker's or shop's page.${clears}` },
    price: { type: t("number"), minimum: 0, description: `What it cost, in the major unit (199.95).${clears}` },
    currency: { type: "string", minLength: 3, maxLength: 3, description: "ISO 4217 for price: USD, EUR. Read only alongside price." },
    folder: { type: "string", maxLength: MAX_FOLDER_NAME_LEN, description: clearable ? "Move it to this folder by name, made if missing; an empty string unfiles it." : "File it under this folder by name, made if missing." },
  };
};

export interface McpTool {
  name: string;
  title: string;
  description: string;
  inputSchema: Record<string, unknown>;
  /** the shape of structuredContent, on every tool that returns it */
  outputSchema?: Record<string, unknown>;
  annotations: { readOnlyHint: boolean; destructiveHint: boolean; idempotentHint: boolean; openWorldHint: boolean };
}

type McpToolHandler = (event: H3Event, args: Record<string, unknown>) => Promise<ToolResult>;
type RegisteredMcpTool = McpTool & { run: McpToolHandler };

const READ = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const ADD = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false };
// destructive, honestly: set_trip REPLACES a title and can clear the dates or the
// trail, and the hint's own definition says false means additive updates only
const SET = { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false };

const MCP_TOOL_REGISTRY: RegisteredMcpTool[] = [
  {
    name: "get_list",
    title: "Read a shared list",
    description: `A shared list as data: title, unit, dates, trail, totals in grams, and every folder with its rows (brand, name, variant, quantity, weight of one unit in grams, classification, note, calories, who carries it; a nested row without carried_by is carried by its parent's carrier). Takes a share code or share link. A list too large to return whole comes back cut and says so in a truncated field: notes go first, then rows off the end (nested rows one by one), and the totals still count every row. ${PROVENANCE}`,
    inputSchema: { type: "object", properties: { share_code: SHARE_ARG }, required: ["share_code"] },
    outputSchema: LIST_OUTPUT,
    annotations: READ,
    run: getList,
  },
  {
    name: "get_list_markdown",
    title: "Read a shared list as Markdown",
    description: `The same list as Markdown: one table per folder and a totals block, the text the site's own Markdown export produces. Takes a share code or share link. A list too large to return whole loses rows off the end of the tables, a line under them says how many, and the totals still count every row. ${PROVENANCE}`,
    inputSchema: { type: "object", properties: { share_code: SHARE_ARG }, required: ["share_code"] },
    annotations: READ,
    run: (_event, args) => getListMarkdown(args),
  },
  {
    name: "search_catalog",
    title: "Search the gear catalog",
    description:
      "Fuzzy search of Mahonia's cited gear catalog by brand, product or kind of gear (\"duplex\", \"zpacks\", \"quilt\"). Each result carries a catalog id, the cited weight in grams and whether it is verified. Use get_catalog_product for every variant of one product.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Two characters or more." },
        limit: { type: "integer", minimum: 1, maximum: SEARCH_LIMIT_MAX, description: `Up to ${SEARCH_LIMIT_MAX}. Default ${SEARCH_LIMIT_DEFAULT}.` },
      },
      required: ["query"],
    },
    outputSchema: SEARCH_OUTPUT,
    annotations: READ,
    run: (_event, args) => search(args),
  },
  {
    name: "get_catalog_product",
    title: "One catalog product, every variant",
    description:
      "One product's variants (sizes, lengths, temperature ratings) with the cited weight and source of each. Give a catalog id from search_catalog, or the brand and product name.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "integer", minimum: 1, description: "A catalog row id; its siblings are the other variants." },
        brand: { type: "string" },
        name: { type: "string", description: "The product name without brand or variant." },
      },
    },
    outputSchema: PRODUCT_OUTPUT,
    annotations: READ,
    run: (_event, args) => product(args),
  },
  {
    name: "create_list",
    title: "Make a new list",
    description:
      "Creates a list and returns its edit link and share link. Optionally with a title, unit, trip dates, a trail link and rows, grouped into folders. Keep the edit link: it is the only way back into the list. When this connector carries a read-and-write access token, the list is also saved to that account's trips (saved_to_account says whether it was); without one the list belongs to whoever holds the edit link.",
    inputSchema: {
      type: "object",
      properties: {
        title: { type: "string", maxLength: MAX_TITLE_LEN },
        unit: UNIT_SCHEMA,
        start_date: { type: "string", description: "YYYY-MM-DD" },
        end_date: { type: "string", description: "YYYY-MM-DD" },
        trail_url: { type: "string", maxLength: TRAIL_URL_LEN, description: "An http(s) link to the route or trail page." },
        trail_label: { type: "string", maxLength: TRAIL_LABEL_LEN, description: "What to call the trail, when the link's own name won't do." },
        trail_distance_km: { type: "number", minimum: 0 },
        folders: {
          type: "array",
          description: "Folders in order, each with its default classification and, optionally, its rows.",
          items: {
            type: "object",
            properties: {
              name: { type: "string", minLength: 1, maxLength: MAX_FOLDER_NAME_LEN },
              classification: { type: "string", enum: CLASSIFICATIONS, description: "What rows in this folder count as unless they say otherwise. Default base." },
              items: { type: "array", items: ITEM_SCHEMA },
            },
            required: ["name"],
          },
        },
        items: { type: "array", description: "Rows not placed through a folder above; each may name its folder.", items: ITEM_SCHEMA },
      },
    },
    outputSchema: CREATE_OUTPUT,
    annotations: ADD,
    run: create,
  },
  {
    name: "add_items",
    title: "Add rows to a list",
    description: `Adds rows to an existing list; each row may name a folder, and a folder that doesn't exist yet is created, and a bag (one set_bags made) to travel in whole. ${TAKES_LIST}`,
    inputSchema: {
      type: "object",
      properties: {
        ...LIST_ARGS,
        items: {
          type: "array",
          minItems: 1,
          items: {
            ...ITEM_SCHEMA,
            properties: { ...ITEM_SCHEMA.properties, bag: { type: "string", description: "A bag the list has (set_bags made it), by name: the whole row travels in it." } },
          },
        },
        folder: { type: "string", maxLength: MAX_FOLDER_NAME_LEN, description: "A folder name for every row that doesn't name its own." },
        again: {
          type: "boolean",
          description:
            "A call identical to one made in the last ten minutes is taken as a retry and adds nothing: the earlier result comes back with repeated set. Pass true to add the same rows a second time on purpose.",
        },
      },
      required: ["items"],
    },
    outputSchema: ADD_OUTPUT,
    annotations: ADD,
    run: addItems,
  },
  {
    name: "set_trip",
    title: "Set a list's title, dates, unit and trail",
    description:
      `Sets any of a list's title, display unit, trip dates and trail on an existing list. Only the fields given change; an empty string clears a date or the trail. ${TAKES_LIST}`,
    inputSchema: {
      type: "object",
      properties: {
        ...LIST_ARGS,
        title: { type: "string", maxLength: MAX_TITLE_LEN },
        unit: UNIT_SCHEMA,
        start_date: { type: "string", description: "YYYY-MM-DD, or an empty string to clear." },
        end_date: { type: "string", description: "YYYY-MM-DD, or an empty string to clear." },
        trail_url: { type: "string", maxLength: TRAIL_URL_LEN, description: "An http(s) link, or an empty string to clear the trail and everything that came with it (label, distance, climb, route)." },
        trail_label: { type: "string", maxLength: TRAIL_LABEL_LEN },
        trail_distance_km: { type: "number", minimum: 0, description: "Stored in metres and shown in the list's own distance unit." },
      },
      required: [],
    },
    outputSchema: TRIP_OUTPUT,
    annotations: SET,
    run: setTrip,
  },
  {
    name: "set_bags",
    title: "Add, change or remove a list's bags",
    description:
      `The luggage a list packs into: a checked case, a cabin bag, a backpack. Each entry names a bag; one the list doesn't have yet is made, one it has is changed in only the fields given. Folders stay categories; bags are where rows travel, set with pack_items. Point row_id at the row that IS the bag (a suitcase row) so its weight counts as the empty weight. ${TAKES_LIST} Answers with every bag's weight.`,
    inputSchema: {
      type: "object",
      properties: {
        ...LIST_ARGS,
        bags: {
          type: "array",
          minItems: 1,
          maxItems: MAX_BAGS,
          items: {
            type: "object",
            properties: {
              name: { type: "string", minLength: 1, maxLength: MAX_BAG_NAME_LEN, description: "The bag, matched to the list's bags by name, ignoring case." },
              rename_to: { type: "string", minLength: 1, maxLength: MAX_BAG_NAME_LEN },
              kind: { ...BAG_KIND_SCHEMA, description: `${BAG_KIND_SCHEMA.description} A new bag defaults to carry-on.` },
              owner: { type: "string", description: "Whose bag, by one of the list's people's names; an empty string clears it." },
              row_id: { type: "string", description: "The id of the top-level row that is this bag (get_list gives ids); an empty string unlinks it." },
              limit_kg: { type: "number", minimum: 0, description: "Its weight allowance; 0 clears it." },
              remove: { type: "boolean", description: "Remove the bag. Its rows stay on the list, in no bag." },
            },
            required: ["name"],
          },
        },
      },
      required: ["bags"],
    },
    outputSchema: PACK_OUTPUT,
    annotations: SET,
    run: setBags,
  },
  {
    name: "pack_items",
    title: "Put rows into bags",
    description:
      `Says which bag each row travels in, splitting a quantity between bags when asked (four T-shirts: two in the cabin bag, two checked). Each entry REPLACES that row's bags; an empty bags array takes it out of every bag. A single bag with no qty takes the whole row. Rows are named by the id get_list gives; a nested row with no bags of its own goes with its parent. ${TAKES_LIST} Answers with every bag's weight and how many rows are still in no bag.`,
    inputSchema: {
      type: "object",
      properties: {
        ...LIST_ARGS,
        items: {
          type: "array",
          minItems: 1,
          maxItems: MAX_ITEMS,
          items: {
            type: "object",
            properties: {
              id: { type: "string", description: "The row's id from get_list." },
              bags: {
                type: "array",
                items: {
                  type: "object",
                  properties: {
                    bag: { type: "string", description: "A bag's name, as set_bags made it." },
                    qty: { type: "integer", minimum: 1, description: "How many of the row go in this bag. Required when the row is split." },
                  },
                  required: ["bag"],
                },
              },
            },
            required: ["id", "bags"],
          },
        },
      },
      required: ["items"],
    },
    outputSchema: PACK_OUTPUT,
    annotations: SET,
    run: packItems,
  },
  {
    name: "update_items",
    title: "Change rows on a list",
    description:
      `Changes rows already on a list, named by the id get_list gives: name, brand, variant, gear type, quantity, weight of one unit in grams, classification, note, worn quantity, or the folder it sits in (moving it, nested rows and all; a folder that doesn't exist yet is made). Only the fields given change; an empty string clears brand, variant, gear type or note, and classification null goes back to the folder's default. A quantity cut below what its bags hold trims the bag shares from the last bag back and says so in bags_trimmed. ${TAKES_LIST}`,
    inputSchema: {
      type: "object",
      properties: {
        ...LIST_ARGS,
        items: {
          type: "array",
          minItems: 1,
          maxItems: MAX_ITEMS,
          items: {
            type: "object",
            properties: {
              id: { type: "string", description: "The row's id from get_list." },
              name: { type: "string", minLength: 1, maxLength: MAX_ITEM_NAME_LEN },
              brand: { type: "string", maxLength: BRAND_LEN },
              variant: { type: "string", maxLength: MAX_VARIANT_LEN },
              gear_type: { type: "string", maxLength: MAX_GEAR_TYPE_LEN },
              qty: { type: "integer", minimum: 1, maximum: QTY_MAX },
              weight_g: { type: "number", minimum: 0, description: "One unit, in grams." },
              classification: { type: ["string", "null"], enum: [...CLASSIFICATIONS, null], description: "base, worn or consumable; null follows the folder." },
              worn_qty: { type: "integer", minimum: 0, description: "Of qty, how many are worn; 0 clears the split." },
              note: { type: "string", maxLength: MAX_ITEM_NOTE_LEN },
              folder: { type: "string", maxLength: MAX_FOLDER_NAME_LEN, description: "Move the row to this folder by name; an empty string unfiles it. Not on a nested row, which stays with its parent." },
            },
            required: ["id"],
          },
        },
      },
      required: ["items"],
    },
    outputSchema: UPDATE_OUTPUT,
    annotations: SET,
    run: updateItems,
  },
  {
    name: "remove_items",
    title: "Remove rows from a list",
    description:
      `Removes rows from a list, named by the id get_list gives. A row with rows nested under it takes them along, and every removed row leaves its bags. A row that is a bag itself (is_bag in get_list) is refused: remove the bag with set_bags first, or unlink its row_id. An id the list doesn't have is reported in missing, not refused. The list's recovery points can bring removed rows back from the site. ${TAKES_LIST}`,
    inputSchema: {
      type: "object",
      properties: {
        ...LIST_ARGS,
        ids: { type: "array", minItems: 1, maxItems: MAX_ITEMS, items: { type: "string" }, description: "Row ids from get_list." },
      },
      required: ["ids"],
    },
    outputSchema: REMOVE_OUTPUT,
    annotations: SET,
    run: removeItems,
  },
  {
    name: "get_plan",
    title: "Read a trip's plan",
    description:
      `The trip plan kept with a list: segments (flights, ground transport, stays, events, with times carrying their UTC offset), docs (entry cards, SIMs, bookings, addresses to show a driver, each with copyable fields and an optional QR payload) and places worth seeing. The plan is private to the list's owner, so a share code opens it only for the account the list is saved to (a read token is enough); otherwise it takes the edit link. Fields are free text typed by whoever holds the edit link.`,
    inputSchema: { type: "object", properties: { ...LIST_ARGS }, required: [] },
    outputSchema: PLAN_OUTPUT,
    annotations: READ,
    run: getPlan,
  },
  {
    name: "set_plan",
    title: "Add to or change a trip's plan",
    description:
      `Adds or changes entries in a list's trip plan. Each entry in segments, docs or places is matched by id: a known id is updated in only the fields given (null clears an optional one), an entry with no id is made and its new id comes back in created. Entries not mentioned stay as they are; remove them with remove_plan_items. Don't store passport, ID or card numbers. ${TAKES_LIST} Answers with the whole plan.`,
    inputSchema: {
      type: "object",
      properties: {
        ...LIST_ARGS,
        segments: { type: "array", maxItems: 100, items: input(SEGMENT, []), description: "A new segment needs kind, title and start." },
        docs: { type: "array", maxItems: 100, items: input(DOC, []), description: "A new doc needs kind and title." },
        places: { type: "array", maxItems: 300, items: input(SPOT, []), description: "A new place needs a name." },
        tz: { type: ["string", "null"], description: "The trip's home zone, IANA (Asia/Bangkok); null clears it." },
      },
      required: [],
    },
    outputSchema: PLAN_OUTPUT,
    annotations: SET,
    run: setPlan,
  },
  {
    name: "remove_plan_items",
    title: "Remove entries from a trip's plan",
    description: `Removes segments, docs or places from a list's trip plan by id, whichever list each id is in. Unknown ids come back in missing. ${TAKES_LIST} Answers with the whole plan.`,
    inputSchema: {
      type: "object",
      properties: { ...LIST_ARGS, ids: { type: "array", minItems: 1, items: { type: "string" } } },
      required: ["ids"],
    },
    outputSchema: PLAN_OUTPUT,
    annotations: SET,
    run: removePlanItems,
  },
  {
    name: "list_my_lists",
    title: "Read my saved lists",
    description: `The lists saved to the connected account (its trips), newest-edited first: share code, title, dates, row count and version. The list tools take that share code in place of an edit link on these lists. Needs the connector to carry the account's access token; a read token is enough. Titles are text the account holder typed.`,
    inputSchema: { type: "object", properties: {} },
    outputSchema: MY_LISTS_OUTPUT,
    annotations: READ,
    run: listMyLists,
  },
  {
    name: "list_members",
    title: "Read a trip's members",
    description: `The accounts let into a list as its members, by the email each signs in with. A member opens the list in the owner's app (心安) with its own account: every row, bag and tick, and the plan without its ownerOnly entries; nothing else of the owner's. Only for a list saved to this connector's account, named by share_code; a read token is enough.`,
    inputSchema: { type: "object", properties: { share_code: OWNER_SHARE_ARG }, required: ["share_code"] },
    outputSchema: MEMBERS_OUTPUT,
    annotations: READ,
    run: (event, args) => membersTool(event, args, "list"),
  },
  {
    name: "add_list_member",
    title: "Let someone into a trip",
    description: `Lets the account signed in as email into a list saved to this connector's account, as a member: it sees and changes the list's rows, bags and ticks and the plan's shared entries in the app, and never the plan's ownerOnly entries or anything else of this account's. The person needs a Pack account already (signing in once with that email makes one). Needs a read-and-write token. Answers with the members.`,
    inputSchema: { type: "object", properties: { share_code: OWNER_SHARE_ARG, email: str("The email the person signs in to Pack with.") }, required: ["share_code", "email"] },
    outputSchema: MEMBERS_OUTPUT,
    annotations: SET,
    run: (event, args) => membersTool(event, args, "add"),
  },
  {
    name: "remove_list_member",
    title: "Take someone out of a trip",
    description: `Takes a member back out of a list saved to this connector's account; the list leaves their app on its next sync. Needs a read-and-write token. Answers with the members.`,
    inputSchema: { type: "object", properties: { share_code: OWNER_SHARE_ARG, email: str("The member's email.") }, required: ["share_code", "email"] },
    outputSchema: MEMBERS_OUTPUT,
    annotations: SET,
    run: (event, args) => membersTool(event, args, "remove"),
  },
  {
    name: "notify_trip",
    title: "Send a trip's people a notification",
    description: `Sends a push notification to the phones of a trip's other people in the app (心安): its members, or with to "all" its other owners as well, never this account. For news they should see now ("订好了", "集合时间改到 8:30"); changes to the plan's timeline already notify on their own, so don't repeat those. A tap opens the trip, at segment_id when given and visible to members. Only for a list saved to this connector's account, named by share_code; needs a read-and-write token, and a few a minute at most.`,
    inputSchema: {
      type: "object",
      properties: {
        share_code: OWNER_SHARE_ARG,
        title: { type: "string", maxLength: NOTIFY_TITLE_MAX, description: "Short, shown in bold." },
        body: { type: "string", maxLength: NOTIFY_BODY_MAX, description: "The message." },
        segment_id: str("A plan segment id (get_plan) to open on a tap."),
        to: { type: "string", enum: ["members", "all"], description: 'members: the trip\'s members only; all (the default): its other owners too.' },
      },
      required: ["share_code", "title", "body"],
    },
    outputSchema: NOTIFY_OUTPUT,
    annotations: ADD,
    run: notifyTrip,
  },
  {
    name: "list_my_gear",
    title: "Read My Gear",
    description: `The gear the connected account owns: every piece with its brand, name, variant, gear type, weight of one unit in grams, classification, calories, note, price and folder, most recently used first, and the folder names. A kit's weight is its parts' plus its own; don't add a kit and its parts to the same list. Give a query to rank by a search instead, or a folder name to keep to one folder. Needs the connector to carry the account's access token. Brands, names, variants, gear types, notes and folder names are text the account holder typed, returned unchanged.`,
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Two characters or more: rank by brand, name and variant instead of by recent use." },
        folder: { type: "string", description: "Only the gear in this folder, by name; an empty string for unfiled gear." },
        limit: { type: "integer", minimum: 1, maximum: GEAR_PAGE_MAX, description: `Up to ${GEAR_PAGE_MAX}. Default ${GEAR_PAGE_DEFAULT}.` },
        offset: { type: "integer", minimum: 0, description: "Skip this many, for the next page." },
      },
    },
    outputSchema: GEAR_LIST_OUTPUT,
    annotations: READ,
    run: listMyGear,
  },
  {
    name: "add_my_gear",
    title: "Add to My Gear",
    description: `Adds pieces of gear to the connected account's My Gear. Each one the account already holds (same brand, name and variant) is reported as already_have and left as it was; use update_my_gear to change it. Every field given is kept as the owner's own, so no list saved later overwrites it. Needs a read-and-write access token.`,
    inputSchema: {
      type: "object",
      properties: {
        items: { type: "array", minItems: 1, maxItems: GEAR_ADD_MAX, items: { type: "object", properties: gearFields(false), required: ["name"] } },
      },
      required: ["items"],
    },
    outputSchema: GEAR_ADD_OUTPUT,
    annotations: ADD,
    run: addMyGear,
  },
  {
    name: "update_my_gear",
    title: "Change a piece of My Gear",
    description: `Changes one piece of gear by its id from list_my_gear. Only the fields given change; null clears a field. A changed field is kept as the owner's own, so no list saved later overwrites it. Needs a read-and-write access token.`,
    inputSchema: {
      type: "object",
      properties: { id: { type: "integer", minimum: 1 }, ...gearFields(true) },
      required: ["id"],
    },
    outputSchema: GEAR_UPDATE_OUTPUT,
    annotations: SET,
    run: updateMyGear,
  },
  {
    name: "set_kit_parts",
    title: "Set a kit's parts in My Gear",
    description: `Makes one piece of My Gear a kit of other pieces, or replaces a kit's parts; the parts given are the whole new set. A kit weighs its own weight plus its parts, so own_weight_g is only what the kit adds by itself (a case, a strap), usually 0, never the total. Each part must already be its own piece of gear (add it with add_my_gear first), can't be a kit, and the kit can't be part of another kit. An empty parts list turns a kit back into a piece that keeps its current total as its weight. Needs a read-and-write access token.`,
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "integer", minimum: 1, description: "The kit's id, from list_my_gear." },
        parts: {
          type: "array",
          maxItems: VAULT_KIT_PARTS_MAX,
          description: "The kit's pieces, in the order to show them.",
          items: {
            type: "object",
            properties: {
              id: { type: "integer", minimum: 1, description: "The piece's id, from list_my_gear." },
              qty: { type: "integer", minimum: 1, maximum: VAULT_KIT_QTY_MAX, description: "How many of it the kit holds; 1 when absent." },
            },
            required: ["id"],
          },
        },
        own_weight_g: { type: "number", minimum: 0, description: "What the kit weighs by itself, beyond its parts; 0 when absent." },
      },
      required: ["id", "parts"],
    },
    outputSchema: GEAR_UPDATE_OUTPUT,
    annotations: SET,
    run: setKitPartsTool,
  },
  {
    name: "remove_my_gear",
    title: "Remove a piece of My Gear",
    description: `Puts one piece of gear away by its id. It stops being offered, and lists that still hold it don't bring it back; restore: true undoes it. Needs a read-and-write access token.`,
    inputSchema: {
      type: "object",
      properties: { id: { type: "integer", minimum: 1 }, restore: { type: "boolean", description: "Bring a removed piece back." } },
      required: ["id"],
    },
    outputSchema: GEAR_REMOVE_OUTPUT,
    annotations: SET,
    run: removeMyGear,
  },
];

/** Public protocol metadata. Handlers stay server-only and never reach tools/list. */
export const MCP_TOOLS: McpTool[] = MCP_TOOL_REGISTRY.map(({ run: _run, ...tool }) => tool);
const mcpToolByName = new Map(MCP_TOOL_REGISTRY.map((tool) => [tool.name, tool]));

export interface ToolResult {
  content: { type: "text"; text: string }[];
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
}

const fail = (text: string): ToolResult => ({ content: [{ type: "text", text }], isError: true });
/** the payload twice, as the spec asks: structured for clients that read it, and the
 *  same JSON as text for the ones (claude.ai among them) that read only text */
const ok = (structured: Record<string, unknown>, text = JSON.stringify(structured)): ToolResult => ({
  content: [{ type: "text", text }],
  structuredContent: structured,
});

export function isKnownTool(name: unknown): name is string {
  return typeof name === "string" && mcpToolByName.has(name);
}

/**
 * Run one tool. The name is known (the route checks isKnownTool first and answers an
 * unknown one with a protocol error, as the spec wants); everything about the
 * ARGUMENTS is answered inside the result with isError, so the model can read what
 * went wrong and correct itself.
 */
export async function callTool(event: H3Event, name: string, rawArgs: unknown): Promise<ToolResult> {
  const args = (rawArgs && typeof rawArgs === "object" ? rawArgs : {}) as Record<string, unknown>;
  const tool = mcpToolByName.get(name);
  return tool ? tool.run(event, args) : fail(`Unknown tool: ${name}`);
}

// ---- reading ---------------------------------------------------------------------

/** A share code out of whatever was pasted: the code, or a share link with or
 *  without the .md twin's suffix. "" when it can't be one. */
export function shareCodeFrom(input: unknown): string {
  if (typeof input !== "string") return "";
  const s = input.trim();
  const m = /\/s\/([^/?#]+?)(?:\.md)?(?:[?#].*)?$/i.exec(s);
  return normalizeShareCode(m ? m[1]! : s);
}

const NO_SHARE = `That isn't a Mahonia share code or share link. A share link looks like ${SITE}/s/CODE; an edit link (with #) opens nothing here.`;
const NO_LIST = "No list is shared at that code. It may have been deleted, or the link replaced.";

async function getList(event: H3Event, args: Record<string, unknown>): Promise<ToolResult> {
  const code = shareCodeFrom(args.share_code);
  if (!code) return fail(NO_SHARE);
  // the read budget is the list's, not the caller's address's (see RATE_LIMITS "mcp")
  await rateLimitSubject("mcp-read", code);
  const snap = await getByShareCode(code);
  if (!snap) return fail(NO_LIST);
  return ok(fitList(describeList(snap, trustedOrigin(event))));
}

async function getListMarkdown(args: Record<string, unknown>): Promise<ToolResult> {
  const code = shareCodeFrom(args.share_code);
  if (!code) return fail(NO_SHARE);
  await rateLimitSubject("mcp-read", code);
  const snap = await getTextByShareCode(code);
  if (!snap) return fail(NO_LIST);
  return { content: [{ type: "text", text: fitMarkdown(listToMarkdown(snap)) }] };
}

/** milligrams to grams, to a tenth: the precision a kitchen scale has */
const grams = (mg: number) => Math.round(mg / 100) / 10;

/**
 * The list as data. A WHITELIST, field by field, rather than the snapshot spread: the
 * snapshot a share code resolves to already carries nothing owner-only (rowToSnapshot),
 * but this is a second read path onto the same rows and it should fail closed on its
 * own. Nothing here reaches for a field it doesn't name.
 */
export function describeList(snap: ListSnapshot, origin: string): Record<string, unknown> {
  const totals = computeTotals(snap);
  const bags = sortedBags(snap.bags);
  const bagName = new Map(bags.map((b) => [b.id, b.name]));
  const row = (it: Item, children: Item[], parent?: Item): Record<string, unknown> => {
    const out: Record<string, unknown> = {
      id: it.id,
      name: it.name,
      display_name: itemDisplayName(it.brand, it.name, it.variant),
      qty: it.qty,
      weight_g: grams(it.unitWeightMg),
      classification: effectiveClassification(it, snap.folders),
    };
    if (it.brand) out.brand = it.brand;
    if (it.variant) out.variant = it.variant;
    if (it.commonName) out.gear_type = it.commonName;
    if (it.wornQty) out.worn_qty = it.wornQty;
    if (it.description) out.note = it.description;
    if (it.kcal != null) out.kcal = it.kcal;
    if (it.needsCooking) out.needs_cooking = true;
    if (it.catalogItemId != null) out.catalog_id = it.catalogItemId;
    // a nested row names its carrier only when it differs from the parent's, as the
    // exporters do; the description says the rest
    const carrier = carrierName(snap, it, parent);
    if (carrier && (!parent || carrier !== carrierName(snap, parent))) out.carried_by = carrier;
    if (bags.length) {
      const asBag = bags.find((b) => b.itemId === it.id);
      if (asBag) out.is_bag = asBag.name;
      const shares = effectivePlacements(it, parent, bags).filter((p) => bagName.has(p.bagId));
      if (shares.length) out.in_bags = shares.map((p) => ({ bag: bagName.get(p.bagId)!, qty: p.qty }));
    }
    if (children.length) out.items = children.map((c) => row(c, [], it));
    return out;
  };
  const folders = exportSections(snap)
    .filter((s) => s.rows.length)
    .map((s) => ({ name: s.name, items: s.rows.map((r) => row(r.item, r.children)) }));
  const out: Record<string, unknown> = {
    title: snap.title,
    share_code: snap.shareCode,
    share_link: `${origin}/s/${snap.shareCode}`,
    unit: snap.displayUnit,
    totals: {
      base_g: Math.round(totals.baseMg / 1000),
      worn_g: Math.round(totals.wornMg / 1000),
      consumable_g: Math.round(totals.consumableMg / 1000),
      carried_g: Math.round(totals.carriedMg / 1000),
      total_g: Math.round(totals.totalMg / 1000),
      item_count: totals.itemCount,
      ...(totals.hasKcal ? { kcal: totals.kcalTotal } : {}),
    },
  };
  if (snap.description) out.description = snap.description;
  if (snap.startDate || snap.endDate) out.dates = { start: snap.startDate ?? null, end: snap.endDate ?? null };
  if (snap.trailUrl || snap.trailDistanceM) {
    out.trail = {
      url: snap.trailUrl ?? null,
      label: snap.trailLabel ?? null,
      distance_m: snap.trailDistanceM ?? null,
      ascent_m: snap.trailAscentM ?? null,
      descent_m: snap.trailDescentM ?? null,
    };
  }
  const days = [...(snap.days ?? [])].sort((a, b) => a.sortOrder - b.sortOrder);
  if (days.length) {
    // a day's climb is typed, or read off the route's profile the way the Trip tab and
    // the share page read it (shared/profile dayClimbs); null only when neither can say
    const climbs = dayClimbs(parseProfile(snap.trailProfile), days.map((d) => d.distanceM ?? 0), snap.trailDistanceM, snap.trailAscentM);
    out.days = days.map((d, i) => ({
      day: dayLabel(i, snap.startDate),
      ...(d.label ? { label: d.label } : {}),
      distance_m: d.distanceM ?? null,
      ascent_m: d.ascentM ?? (d.distanceM ? (climbs[i]?.ascentM ?? null) : null),
    }));
  }
  if (snap.people?.length) out.people = snap.people.map((p) => p.name);
  if (bags.length) {
    const plan = planBags(snap);
    out.bags = describeBags(plan, snap);
    out.unpacked_rows = plan.unplaced.length;
  }
  if (snap.authorName) out.author = snap.authorName;
  // the rows last: a reader meets the trip's facts before tens of kilobytes of them,
  // and fitList's notice slots in between without reordering anything
  out.folders = folders;
  return out;
}

/**
 * The most get_list may answer with, in bytes of its JSON. Claude Code counts a tool
 * result past 25,000 tokens (its MAX_MCP_OUTPUT_TOKENS default) as too large and puts
 * it in a file the model has to read back in slices, notice and all; an in-band cut it
 * can read whole is better. Bytes, not characters: a CJK character is one string unit,
 * three bytes and about one token, so a byte ceiling tracks tokens across scripts where
 * a character one is out by three for the lists tidyText goes to lengths to keep. At
 * ~3 bytes a token for all-CJK text this is under 22,000 tokens; ASCII JSON runs 3.5
 * to 4, so 16,000 to 19,000. A list within MAX_ITEMS can be thirty times this: a row is
 * 150-odd bytes before its note, and a note up to 2,000 characters.
 */
export const GET_LIST_MAX_BYTES = 65_536;

/** the head fields fitList will give up, largest first, when the rest alone is too big */
const SHEDDABLE = ["days", "trail", "description", "people"] as const;

/**
 * A described list cut down to the ceiling when it is over it, in three tiers, each
 * said in the `truncated` field rather than in prose. Notes first: the longest free
 * text on a row, and the field a model needs least to reason about a pack. Then rows
 * off the end in reading order, a nested row counting as its own so a large group is
 * cut inside rather than dropped whole, the most that fit found by bisection. Then, only
 * when the list's own facts are too big by themselves (sixty day labels of control
 * characters, a percent-encoded trail link), those fields, largest first. The totals
 * stay as computed over the whole list. A list under the ceiling comes back as it was.
 */
export function fitList(described: Record<string, unknown>, max = GET_LIST_MAX_BYTES): Record<string, unknown> {
  const size = (value: unknown) => Buffer.byteLength(JSON.stringify(value));
  if (size(described) <= max) return described;
  type Row = Record<string, unknown> & { items?: Row[] };
  type Folder = { name: string; items: Row[] };
  const { folders: whole, ...head } = described as Record<string, unknown> & { folders: Folder[] };
  let notes = false;
  const stripNote = ({ note, items, ...rest }: Row): Row => {
    if (note !== undefined) notes = true;
    return items ? { ...rest, items: items.map(stripNote) } : rest;
  };
  const folders = whole.map((f) => ({ ...f, items: f.items.map(stripNote) }));
  const rowsIn = (rows: Row[]) => rows.reduce((n, r) => n + 1 + (r.items?.length ?? 0), 0);
  const total = folders.reduce((n, f) => n + rowsIn(f.items), 0);
  // the first n rows in reading order: a parent, then each of its nested rows, so the
  // cut can land inside a group; a folder left with nothing is left out
  const keep = (n: number): Folder[] => {
    const out: Folder[] = [];
    let left = n;
    for (const f of folders) {
      const items: Row[] = [];
      for (const r of f.items) {
        if (left <= 0) break;
        left--;
        if (!r.items) items.push(r);
        else {
          const kids = r.items.slice(0, left);
          left -= kids.length;
          const { items: _, ...own } = r;
          items.push(kids.length ? { ...own, items: kids } : own);
        }
      }
      if (items.length) out.push({ ...f, items });
    }
    return out;
  };
  const build = (n: number, shed: readonly string[] = []) => {
    const kept = keep(n);
    const rows = total - kept.reduce((c, f) => c + rowsIn(f.items), 0);
    const rest = Object.fromEntries(Object.entries(head).filter(([k]) => !shed.includes(k)));
    const truncated = { ...(notes ? { notes: true } : {}), ...(rows ? { rows } : {}), ...(shed.length ? { fields: shed } : {}) };
    return { ...rest, truncated, folders: kept };
  };
  // the largest n whose answer fits; hi is one past the top so the whole note-stripped
  // list is a candidate, and it can't be picked when nothing was stripped, since then
  // it is the input over again
  let lo = 0;
  let hi = total + 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (size(build(mid)) <= max) lo = mid;
    else hi = mid;
  }
  if (lo > 0 || size(build(0)) <= max) return build(lo);
  // the list's own facts are too big by themselves: give them up, largest first; what
  // is left (title, links, unit, totals, author) is a few hundred bytes by the caps
  const shed: string[] = [];
  for (const key of SHEDDABLE) {
    if (!(key in head)) continue;
    shed.push(key);
    if (size(build(0, shed)) <= max) break;
  }
  return build(0, shed);
}

/** the exporter's table scaffolding (shared/exporters/markdown), read back line by line */
const MD_HEADER = "| Item | Qty | Weight |";
const MD_RULE = "| --- | ---: | ---: |";

/**
 * The Markdown answer cut to the same ceiling, when it is over it: rows off the end of
 * the tables, a nested row on its own (it follows its parent, so it goes first), an
 * emptied folder's heading with them, and one line under the tables saying how many
 * are missing. The totals block at the foot is computed over every row and stays. This
 * lives here, not in the exporter, because the exporter is what /s/{code}.md serves
 * byte for byte; only the tool's answer has a budget. Under the ceiling the text is
 * the exporter's, untouched.
 */
export function fitMarkdown(text: string, max = GET_LIST_MAX_BYTES): string {
  const bytes = (line: string) => Buffer.byteLength(line);
  let total = bytes(text);
  if (total <= max) return text;
  const lines = text.split("\n");
  // the foot: the rule and the totals under it, when the list has weights. A row can't
  // be a bare "---" (rows start with a pipe), so the last one is the rule.
  const rule = lines.lastIndexOf("---");
  const foot = rule >= 0 ? lines.slice(rule) : [];
  const body = rule >= 0 ? lines.slice(0, rule) : lines;
  // the body: the title, then per folder a heading, a blank, the header, the rule, its
  // rows and a closing blank, in the exporter's own order
  type Section = { head: string[]; rows: string[] };
  const lead: string[] = [];
  const sections: Section[] = [];
  for (const line of body) {
    const current = sections.at(-1);
    if (line.startsWith("## ")) sections.push({ head: [line], rows: [] });
    else if (!current) lead.push(line);
    else if (line.startsWith("| ") && line !== MD_HEADER && line !== MD_RULE) current.rows.push(line);
    else if (current.rows.length === 0) current.head.push(line);
    // the blank that closes a folder's rows is not kept: the assembly below puts it back
  }
  const notice = (n: number) => `_${n} more row${n === 1 ? "" : "s"} not shown; the totals count every row._`;
  let omitted = 0;
  // what the notice adds: its own line and a blank under it, each with a newline
  const fits = () => total + bytes(notice(omitted)) + 2 <= max;
  while (!fits() && sections.length) {
    const last = sections.at(-1)!;
    const row = last.rows.pop();
    if (row !== undefined) {
      omitted++;
      total -= bytes(row) + 1;
    }
    if (last.rows.length === 0) {
      // the heading, blank, header and rule of a folder with no rows left, and its closing blank
      for (const line of last.head) total -= bytes(line) + 1;
      total -= 1;
      sections.pop();
    }
  }
  const out = [...lead];
  for (const s of sections) out.push(...s.head, ...s.rows, "");
  out.push(notice(omitted), "", ...foot);
  return out.join("\n");
}

async function search(args: Record<string, unknown>): Promise<ToolResult> {
  const query = typeof args.query === "string" ? args.query.trim().slice(0, 100) : "";
  if (query.length < 2) return fail("Give at least two characters to search for.");
  const limit = clampInt(args.limit, 1, SEARCH_LIMIT_MAX, SEARCH_LIMIT_DEFAULT);
  const rows = await searchCatalog(await useCatalogDb(), query, limit);
  return ok({
    query,
    results: rows.map((r) => ({
      id: r.id,
      brand: r.brand,
      name: r.name,
      variant: r.variant,
      display_name: itemDisplayName(r.brand, r.name, r.variant),
      weight_g: grams(r.weightMg),
      gear_type: r.commonName ?? null,
      category: r.categoryHint ?? null,
      kcal: r.kcal ?? null,
      verified: r.verified,
      weight_source: r.weightSource,
    })),
  });
}

async function product(args: Record<string, unknown>): Promise<ToolResult> {
  const id = clampInt(args.id, 1, Number.MAX_SAFE_INTEGER, 0) || undefined;
  const brand = typeof args.brand === "string" ? args.brand.trim().slice(0, 200) : undefined;
  const name = typeof args.name === "string" ? args.name.trim().slice(0, 200) : undefined;
  if (!id && !name) return fail("Give a catalog id from search_catalog, or the product's name (and brand).");
  const found = await productVariants(await useCatalogDb(), { id, brand, name });
  if (!found) return fail("No active catalog product matches that. Try search_catalog first and pass an id from its results.");
  return ok({
    brand: found.brand,
    name: found.name,
    gear_type: found.commonName,
    category: found.categoryHint,
    variants: found.variants.map((v) => ({
      id: v.id,
      variant: v.variant,
      weight_g: grams(v.weightMg),
      verified: v.verified,
      weight_source: v.weightSource,
      source_url: v.sourceUrl,
      kcal: v.kcal,
    })),
  });
}

// ---- writing ---------------------------------------------------------------------

/**
 * The edit hash out of an edit link: the token after the # of a full link, a bare
 * /e/CODE#token path, or the token on its own. Null for anything else, a share link
 * included. The token is hashed here and the hash is all that travels further, the
 * way requireEditHash treats a bearer.
 */
export function editHashFrom(input: unknown): string | null {
  if (typeof input !== "string") return null;
  const s = input.trim();
  const at = s.indexOf("#");
  const token = at >= 0 ? s.slice(at + 1) : s;
  return /^[A-Za-z0-9_-]{16,128}$/.test(token) ? sha256Hex(token) : null;
}

const NO_EDIT = `That isn't an edit link. One looks like ${SITE}/e/CODE#token, and the part after # is what opens the list for changes; a share link can't.`;
const NO_EDIT_LIST = "That edit link doesn't open a list. Check it was copied whole, including everything after the #.";

/**
 * The edit hash of the list a tool names, or the failed result saying why not. The
 * one way in for every tool that changes a list or reads its private plan: exactly
 * one of `edit_link` (the sharing capability, as it always was) or `share_code`, which
 * opens the list only when the connector's access token belongs to the account that
 * has CLAIMED it (and it is live), with write scope for a write. Either way the rest
 * of the tool runs on the same edit hash, so nothing downstream knows which it was.
 */
async function listHashFor(event: H3Event, args: Record<string, unknown>, need: AccessScope): Promise<string | ToolResult> {
  const given = (v: unknown) => v != null && !(typeof v === "string" && !v.trim());
  const hasLink = given(args.edit_link);
  const hasCode = given(args.share_code);
  if (hasLink && hasCode) return fail("Give edit_link or share_code, not both.");
  if (!hasLink && !hasCode) return fail(`${NO_EDIT} Give the list's edit_link, or its share_code when the list is saved to this connector's account.`);
  if (hasLink) return editHashFrom(args.edit_link) ?? fail(NO_EDIT);
  const code = shareCodeFrom(args.share_code);
  if (!code) return fail(NO_SHARE);
  const where = `${trustedOrigin(event)}/account`;
  const access = await connectorAccount(event);
  if (access === "missing") return fail(`A share code opens a list for changes only when this connector carries the access token of the account the list is saved to. Use the list's edit_link, or make a token at ${where}.`);
  if (access === "revoked") return fail(`That access token doesn't open an account any more; it may have been revoked. Make a new one at ${where}, or use the list's edit_link.`);
  if (need === "write" && access.scope !== "write") return fail(`This access token can only read. Make a read-and-write one at ${where} to change your lists, or use the list's edit_link.`);
  const hash = await claimedEditHash(await useAccountDb(), access.userId, code);
  if (!hash) return fail("That list isn't saved to this connector's account (list_my_lists names the ones that are). For someone else's list, use its edit_link.");
  return hash;
}

function clampInt(raw: unknown, min: number, max: number, fallback: number): number {
  if (typeof raw !== "number" || !Number.isFinite(raw)) return fallback;
  return Math.max(min, Math.min(max, Math.round(raw)));
}

/** One row as the reducer stores it, or the sentence explaining why it can't be. */
function toItem(raw: unknown, folderId: string | null, sortOrder: number): Item | string {
  if (!raw || typeof raw !== "object") return "Each row must be an object with at least a name.";
  const r = raw as Record<string, unknown>;
  const name = typeof r.name === "string" ? r.name.trim() : "";
  if (!name) return "Every row needs a name.";
  if (r.classification != null && !CLASSIFICATIONS.includes(r.classification as Classification)) {
    return `"${String(r.classification)}" isn't a classification; use base, worn or consumable.`;
  }
  if (r.weight_g != null && (typeof r.weight_g !== "number" || !(r.weight_g >= 0))) return `weight_g on "${name}" must be a number of grams, 0 or more.`;
  const qty = clampInt(r.qty, 1, QTY_MAX, 1);
  const item: Item = {
    id: uid(),
    folderId,
    name,
    unitWeightMg: typeof r.weight_g === "number" ? Math.round(r.weight_g * 1000) : 0,
    qty,
    classification: (r.classification as Classification | undefined) ?? null,
    sortOrder,
  };
  if (typeof r.brand === "string" && r.brand.trim()) item.brand = r.brand.trim();
  if (typeof r.variant === "string" && r.variant.trim()) item.variant = r.variant.trim();
  if (typeof r.gear_type === "string" && r.gear_type.trim()) {
    item.commonName = r.gear_type.trim();
    item.commonNameOverridden = true;
  }
  if (typeof r.note === "string" && r.note.trim()) item.description = r.note.trim();
  if (typeof r.worn_qty === "number") {
    // a row that is entirely worn is a worn row, not a base row with a split the size
    // of itself, which the reducer reads as no split at all
    const worn = clampInt(r.worn_qty, 0, qty, 0);
    if (worn > 0 && worn >= qty) item.classification = item.classification ?? "worn";
    else if (worn > 0) item.wornQty = worn;
  }
  if (typeof r.kcal === "number") item.kcal = clampInt(r.kcal, 0, 1_000_000, 0);
  if (typeof r.needs_cooking === "boolean") item.needsCooking = r.needs_cooking;
  if (r.catalog_id != null) {
    if (!isCatalogId(r.catalog_id)) return `catalog_id on "${name}" isn't a catalog id; take one from search_catalog.`;
    item.catalogItemId = r.catalog_id;
    // whether the caller gave a figure of their own, decided before the catalog's
    // arrives (linkCatalog); the reducer keeps the flag either way
    item.weightOverridden = typeof r.weight_g === "number";
  }
  return item;
}

/**
 * What a row takes from the catalog row it names: the editor's own pick, done here.
 * The cited weight becomes the row's weight unless the caller gave one (then theirs
 * stays and is marked overridden, with the catalog's kept as the baseline the
 * "catalog changed" nudge compares against); brand, variant and gear type fill in
 * where the caller left them blank. An id that names nothing is the caller's
 * mistake to hear about, not a silent unlinked row.
 */
async function linkCatalog(items: Item[]): Promise<string | null> {
  const ids = items.map((i) => i.catalogItemId).filter(isCatalogId);
  if (!ids.length) return null;
  const rows = await catalogRowsById(await useCatalogDb(), ids);
  for (const item of items) {
    if (!isCatalogId(item.catalogItemId)) continue;
    const row = rows.get(item.catalogItemId);
    if (!row) return `catalog_id ${item.catalogItemId} isn't in the catalog; take an id from search_catalog.`;
    item.catalogWeightMgAtLink = row.weightMg;
    if (!item.weightOverridden) item.unitWeightMg = row.weightMg;
    if (!item.brand && row.brand) item.brand = row.brand;
    if (!item.variant && row.variant) item.variant = row.variant;
    if (!item.commonName && row.commonName) item.commonName = row.commonName;
    if (item.kcal == null && row.kcal != null) item.kcal = row.kcal;
    // the catalog's name for the product, the way a pick stores it, so the editor's
    // live-resolve keeps it current; a name the caller typed differently is theirs
    if (tidyText(item.name).toLowerCase() === tidyText(row.name).toLowerCase()) item.name = row.name;
    else item.nameOverridden = true;
  }
  return null;
}

/**
 * The folder a row names, found or made. Names compare tidied and case-folded, the
 * spelling the reducer stores ("Ryan's" and "Ryan’s" are one folder). A made folder
 * takes the hue the editor would give it (colorKeyForName: "Shelter" reads in the
 * shelter colour, an unknown name takes the next free one), so a list an assistant
 * built looks like one a person built.
 */
class FolderBook {
  readonly folders: Folder[];
  readonly made: Folder[] = [];
  constructor(existing: readonly Folder[]) {
    this.folders = [...existing];
  }
  find(name: string): Folder | undefined {
    const want = tidyText(name).toLowerCase();
    return this.folders.find((f) => tidyText(f.name).toLowerCase() === want);
  }
  resolve(name: string, classification: Classification = "base"): Folder | string {
    const found = this.find(name);
    if (found) return found;
    if (this.folders.length >= MAX_FOLDERS) return `A list holds at most ${MAX_FOLDERS} folders.`;
    const used = this.folders.map((f) => f.colorKey ?? "other");
    const folder: Folder = {
      id: uid(),
      name: tidyText(name),
      colorKey: colorKeyForName(name, used),
      defaultClassification: classification,
      sortOrder: this.folders.length,
    };
    this.folders.push(folder);
    this.made.push(folder);
    return folder;
  }
}

/**
 * The two write tools accept rows in different envelopes, but every row follows the
 * same path: an item-level folder wins over the surrounding folder, a missing named
 * folder is made, and its sort order is the next free slot in that folder. Keeping
 * that policy here means create_list and add_items cannot quietly diverge on a later
 * validation or ordering change.
 */
class ItemPlan {
  readonly items: Item[] = [];
  private readonly counted = new Map<string | null, number>();

  constructor(
    readonly folders: FolderBook,
    private readonly existingItems: readonly Item[] = [],
  ) {}

  place(raw: unknown, fallbackFolder: Folder | null): string | null {
    let folder = fallbackFolder;
    const named = raw && typeof raw === "object" ? (raw as Record<string, unknown>).folder : undefined;
    if (typeof named === "string" && named.trim()) {
      const resolved = this.folders.resolve(named);
      if (typeof resolved === "string") return resolved;
      folder = resolved;
    }
    const folderId = folder?.id ?? null;
    const sortOrder = this.nextSortOrder(folderId);
    const item = toItem(raw, folderId, sortOrder);
    if (typeof item === "string") return item;
    this.items.push(item);
    return null;
  }

  placeAll(rows: readonly unknown[], fallbackFolder: Folder | null): string | null {
    for (const row of rows) {
      const problem = this.place(row, fallbackFolder);
      if (problem) return problem;
    }
    return null;
  }

  private nextSortOrder(folderId: string | null): number {
    // New rows go after what the folder already holds: past its highest sortOrder,
    // not its count, since a removed row leaves a hole the count would fill mid-folder.
    const next = this.counted.get(folderId) ?? nextSortOrder(this.existingItems, folderId);
    this.counted.set(folderId, next + 1);
    return next;
  }
}

async function create(event: H3Event, args: Record<string, unknown>): Promise<ToolResult> {
  // the one write with no list to key on: per address, like the web's create
  await rateLimit(event, "mcp-write");
  const plan = new ItemPlan(new FolderBook([]));
  if (args.folders != null) {
    if (!Array.isArray(args.folders)) return fail("folders must be an array.");
    for (const f of args.folders) {
      if (!f || typeof f !== "object") return fail("Each folder needs a name.");
      const fr = f as Record<string, unknown>;
      if (typeof fr.name !== "string" || !fr.name.trim()) return fail("Each folder needs a name.");
      if (fr.classification != null && !CLASSIFICATIONS.includes(fr.classification as Classification)) {
        return fail(`"${String(fr.classification)}" isn't a classification; use base, worn or consumable.`);
      }
      const folder = plan.folders.resolve(fr.name as string, (fr.classification as Classification | undefined) ?? "base");
      if (typeof folder === "string") return fail(folder);
      if (fr.items != null) {
        if (!Array.isArray(fr.items)) return fail("A folder's items must be an array.");
        const problem = plan.placeAll(fr.items, folder);
        if (problem) return fail(problem);
      }
    }
  }
  if (args.items != null) {
    if (!Array.isArray(args.items)) return fail("items must be an array.");
    const problem = plan.placeAll(args.items, null);
    if (problem) return fail(problem);
  }
  if (plan.items.length > MAX_ITEMS) return fail(`A list holds at most ${MAX_ITEMS} rows; this would make ${plan.items.length}.`);

  const meta = tripMeta(args, true);
  if (typeof meta === "string") return fail(meta);
  const unlinked = await linkCatalog(plan.items);
  if (unlinked) return fail(unlinked);
  const data: ListData = { folders: plan.folders.folders, items: plan.items };
  const { editToken, snapshot } = await createList({ ...meta, data });
  const origin = trustedOrigin(event);
  const saved = await saveToAccount(event, editToken);
  return ok({
    title: snapshot.title,
    edit_link: `${origin}${editLinkPath(snapshot.shareCode, editToken)}`,
    share_link: `${origin}/s/${snapshot.shareCode}`,
    share_code: snapshot.shareCode,
    folders: snapshot.folders.length,
    items: snapshot.items.length,
    totals: describeList(snapshot, origin).totals,
    saved_to_account: saved === true,
    ...(typeof saved === "string" ? { account_note: saved } : {}),
  });
}

/**
 * Attach a list create_list just made to the connector's account, the way a signed-in
 * browser claims the lists it makes (/api/lists/claim): the same claimLists, then the
 * same vault backfill. True when it's claimed; false for an anonymous connector, which
 * is today's behaviour and needs no word; otherwise the sentence saying why not.
 *
 * A read-and-write token is required. Claiming changes the account — a list appears
 * in its trips and its gear in My Gear — and a read token is the owner's promise that
 * the assistant changes nothing there.
 *
 * Never throws. The list already exists by the time this runs and its edit link is the
 * only way back into it, so a dead token, a spent budget or a database fault all end
 * in a note beside the link, never in a failed call that loses it.
 */
async function saveToAccount(event: H3Event, editToken: string): Promise<boolean | string> {
  const where = `${trustedOrigin(event)}/account`;
  const later = "Open the edit link while signed in to add it to your trips.";
  try {
    const account = await connectorAccount(event);
    if (account === "missing") return false;
    if (account === "revoked") return `This list wasn't saved to an account: the connector's access token doesn't open one any more. Make a new one at ${where}. ${later}`;
    if (account.scope !== "write") return `This list wasn't saved to your account: the connector's access token can only read. A read-and-write one from ${where} saves new lists to your trips. ${later}`;
    // per account, like the gear tools: the web's claim budget, spent by whoever the
    // token belongs to rather than by Anthropic's shared address
    await rateLimitSubject("list-claim", `claim:${account.userId}`);
    const db = await useAccountDb();
    // the vault tables as well as the account's: on Neon they're ensured on first use,
    // not migrated, and the backfill below writes them (see claim.post.ts)
    await useVaultDb();
    await claimLists(db, account.userId, [editToken]);
    await backfillVaultFromClaims(db, account.userId).catch((e) => {
      console.error("[vault backfill]", e);
    });
    return true;
  } catch (e) {
    console.error("[mcp list claim]", e);
    return `This list was made but couldn't be saved to your account just now. ${later}`;
  }
}

/** The meta fields the two trip tools share, validated, or the sentence that failed.
 *  `creating` is create_list: a new list has no distance unit yet, so a distance given
 *  in kilometres picks km; on an existing list the owner's pick stands. */
function tripMeta(args: Record<string, unknown>, creating = false): Record<string, unknown> | string {
  const meta: Record<string, unknown> = {};
  if (args.title != null) {
    if (typeof args.title !== "string") return "title must be text.";
    meta.title = args.title;
  }
  if (args.unit != null) {
    if (!UNITS.includes(args.unit as Unit)) return `"${String(args.unit)}" isn't a unit; use g, kg, oz or lb.`;
    meta.displayUnit = args.unit;
  }
  for (const [key, field] of [["start_date", "startDate"], ["end_date", "endDate"]] as const) {
    const v = args[key];
    if (v == null) continue;
    if (typeof v !== "string") return `${key} must be a YYYY-MM-DD date.`;
    if (v === "") {
      meta[field] = "";
      continue;
    }
    const date = normalizeCalendarDate(v);
    if (!date) return `"${v}" isn't a date; use YYYY-MM-DD.`;
    meta[field] = date;
  }
  if (typeof meta.startDate === "string" && typeof meta.endDate === "string" && meta.startDate && meta.endDate && meta.endDate < meta.startDate) {
    return "end_date is before start_date.";
  }
  if (args.trail_url != null) {
    if (typeof args.trail_url !== "string") return "trail_url must be an http(s) link.";
    // clearing the link clears what described its route, as the editor does
    if (args.trail_url.trim() === "") Object.assign(meta, { trailUrl: "" }, CLEARS_WITH_LINK);
    else {
      const href = normalizeTrailUrl(args.trail_url);
      if (!href) return `"${args.trail_url}" isn't an http(s) link.`;
      meta.trailUrl = href;
    }
  }
  if (args.trail_label != null) {
    if (typeof args.trail_label !== "string") return "trail_label must be text.";
    meta.trailLabel = args.trail_label;
  }
  if (args.trail_distance_km != null) {
    if (typeof args.trail_distance_km !== "number" || !(args.trail_distance_km >= 0)) return "trail_distance_km must be a number of kilometres, 0 or more.";
    meta.trailDistanceM = Math.round(args.trail_distance_km * 1000);
    if (creating) meta.trailDistanceUnit = "km";
  }
  return meta;
}

// A retried add_items must not add its rows twice. Clients retry a call that timed
// out or lost its answer, and nothing in the protocol marks the retry; so an
// add_items identical to one this list took in the last ten minutes (same rows, same
// folder, same edit link: the arguments, stably serialised, hashed with the edit hash)
// answers with that call's result and `repeated: true`, and adds nothing. The window
// is in the shared KV store the rate limiter uses, so it holds across serverless
// instances; without a shared store it degrades to per instance, as the budgets do.
// A person who means the same rows twice says so with `again: true`, which skips the
// window; the tool's description tells the model, and `repeated` tells it after.
//
// Keyed on the edit hash, so a stored answer only ever goes back to a caller holding
// the same link (it carries the share link and totals, nothing more). create_list has
// no such key: two callers making byte-identical lists from one address range would
// be handed one edit link, so a retried create makes a second list instead, which is
// a spare list rather than a leaked capability.
const REPLAY_WINDOW_S = 10 * 60;
function replayKey(hash: string, tool: string, args: Record<string, unknown>): string {
  const { edit_link: _link, share_code: _code, again: _again, ...rest } = args;
  return `mcp:replay:${sha256Hex(`${hash}|${tool}|${stableJson(rest)}`)}`;
}
function stableJson(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stableJson).join(",")}]`;
  if (v && typeof v === "object") {
    return `{${Object.keys(v as Record<string, unknown>).sort().map((k) => `${JSON.stringify(k)}:${stableJson((v as Record<string, unknown>)[k])}`).join(",")}}`;
  }
  return JSON.stringify(v) ?? "null";
}

async function addItems(event: H3Event, args: Record<string, unknown>): Promise<ToolResult> {
  const hash = await listHashFor(event, args, "write");
  if (typeof hash !== "string") return hash;
  // the write budget is the list's: spent once the link has yielded a hash to key it
  // on, so a call with no link costs nothing past the endpoint's own guard
  await rateLimitSubject("mcp-write", hash);
  if (!Array.isArray(args.items) || !args.items.length) return fail("items must be a non-empty array of rows.");
  if (args.again != null && typeof args.again !== "boolean") return fail("again must be true or false.");
  const key = replayKey(hash, "add_items", args);
  if (args.again !== true) {
    const prior = await useKv().getItem<Record<string, unknown>>(key).catch(() => null);
    if (prior) {
      const structured = { ...prior, repeated: true };
      return ok(structured, `${JSON.stringify(structured)}\nThis repeats a call made in the last ten minutes, so the rows were not added again. Pass again: true to add them a second time.`);
    }
  }
  const snap = await getByEditHash(hash);
  if (!snap) return fail(NO_EDIT_LIST);
  if (snap.items.length + args.items.length > MAX_ITEMS) return fail(`A list holds at most ${MAX_ITEMS} rows; this one has ${snap.items.length}.`);

  const plan = new ItemPlan(new FolderBook(snap.folders), snap.items);
  let fallback: Folder | null = null;
  if (typeof args.folder === "string" && args.folder.trim()) {
    const got = plan.folders.resolve(args.folder);
    if (typeof got === "string") return fail(got);
    fallback = got;
  }
  const problem = plan.placeAll(args.items, fallback);
  if (problem) return fail(problem);
  // a row's bag: the whole row in it, as pack_items puts one there (setPlacements,
  // which the reducer heals like any placement); placeAll made one item per row, in order
  const bags = sortedBags(snap.bags);
  const placed: Op[] = [];
  for (const [i, raw] of args.items.entries()) {
    const named = (raw as Record<string, unknown>).bag;
    if (named == null || (typeof named === "string" && !named.trim())) continue;
    const bag = typeof named === "string" ? bags.find((b) => bagKey(b.name) === bagKey(named)) : undefined;
    if (!bag) return fail(`items[${i}].bag: the list has no bag named "${String(named)}"; ${bags.length ? `it has ${bags.map((b) => b.name).join(", ")}` : "make it with set_bags first"}.`);
    const item = plan.items[i]!;
    placed.push({ t: "setPlacements", id: item.id, placements: [{ bagId: bag.id, qty: item.qty }] });
  }
  const unlinked = await linkCatalog(plan.items);
  if (unlinked) return fail(unlinked);
  const ops: Op[] = [
    ...plan.folders.made.map((folder): Op => ({ t: "addFolder", folder })),
    ...plan.items.map((item): Op => ({ t: "addItem", item })),
    ...placed,
  ];
  const after = await applyOpsByEditHash(hash, ops);
  if (!after) return fail(NO_EDIT_LIST);
  const origin = trustedOrigin(event);
  const result = {
    added: plan.items.length,
    folders_made: plan.folders.made.map((f) => f.name),
    share_link: `${origin}/s/${after.shareCode}`,
    totals: describeList(after, origin).totals,
    repeated: false,
  };
  // remembered after the write, never before: a call that failed leaves no window,
  // so its retry goes through
  await useKv().setItem(key, result, { ttl: REPLAY_WINDOW_S }).catch(() => {});
  return ok(result);
}

/** the bags as get_list, set_bags and pack_items answer with them — one shape */
function describeBags(plan: BagPlan, list: Pick<ListData, "people">): Record<string, unknown>[] {
  return plan.bags.map((s) => ({
    name: s.bag.name,
    kind: s.bag.kind,
    owner: personName(list.people, s.bag.personId) ?? null,
    row_id: s.bag.itemId ?? null,
    empty_g: Math.round(s.tareMg / 1000),
    contents_g: Math.round(s.contentsMg / 1000),
    total_g: Math.round(s.totalMg / 1000),
    limit_kg: s.bag.limitMg != null ? s.bag.limitMg / 1_000_000 : null,
    over: s.over,
    unweighed_rows: s.unweighed,
    rows: s.entries.length,
  }));
}

function packResult(after: ListSnapshot, origin: string): Record<string, unknown> {
  const plan = planBags(after);
  return { bags: describeBags(plan, after), unpacked_rows: plan.unplaced.length, share_link: `${origin}/s/${after.shareCode}` };
}

const bagKey = (name: string) => tidyText(name).trim().toLowerCase();

async function setBags(event: H3Event, args: Record<string, unknown>): Promise<ToolResult> {
  const hash = await listHashFor(event, args, "write");
  if (typeof hash !== "string") return hash;
  await rateLimitSubject("mcp-write", hash);
  if (!Array.isArray(args.bags) || !args.bags.length) return fail("bags must be a non-empty array.");
  const snap = await getByEditHash(hash);
  if (!snap) return fail(NO_EDIT_LIST);
  // a working copy of the bags, so two entries in one call see each other (a rename
  // then a reference to the new name, a made bag then its owner)
  const working: Bag[] = sortedBags(snap.bags).map((b) => ({ ...b }));
  const ops: Op[] = [];
  for (const [i, raw] of args.bags.entries()) {
    if (!raw || typeof raw !== "object") return fail(`bags[${i}] must be an object.`);
    const e = raw as Record<string, unknown>;
    if (typeof e.name !== "string" || !e.name.trim()) return fail(`bags[${i}] needs a name.`);
    const found = working.find((b) => bagKey(b.name) === bagKey(e.name as string));
    if (e.remove === true) {
      if (!found) return fail(`bags[${i}]: the list has no bag named "${e.name}".`);
      ops.push({ t: "removeBag", id: found.id });
      working.splice(working.indexOf(found), 1);
      continue;
    }
    if (e.kind != null && !(BAG_KINDS as readonly string[]).includes(e.kind as string)) return fail(`bags[${i}].kind must be one of ${BAG_KINDS.join(", ")}.`);
    let personId: string | null | undefined;
    if (typeof e.owner === "string") {
      if (!e.owner.trim()) personId = null;
      else {
        const p = snap.people?.find((x) => x.name.trim().toLowerCase() === (e.owner as string).trim().toLowerCase());
        if (!p) return fail(`bags[${i}].owner: the list has no person named "${e.owner}"${snap.people?.length ? `; it has ${snap.people.map((x) => x.name).join(", ")}` : ""}.`);
        personId = p.id;
      }
    }
    let itemId: string | null | undefined;
    if (typeof e.row_id === "string") {
      if (!e.row_id) itemId = null;
      else {
        const row = snap.items.find((x) => x.id === e.row_id);
        if (!row) return fail(`bags[${i}].row_id: no row has id "${e.row_id}".`);
        if (row.parentId) return fail(`bags[${i}].row_id: a bag's row must be a top-level row, not a nested one.`);
        const other = working.find((b) => b.itemId === row.id && b !== found);
        if (other) return fail(`bags[${i}].row_id: that row is already the bag "${other.name}".`);
        itemId = row.id;
      }
    }
    let limitMg: number | null | undefined;
    if (e.limit_kg != null) {
      if (typeof e.limit_kg !== "number" || !Number.isFinite(e.limit_kg) || e.limit_kg < 0) return fail(`bags[${i}].limit_kg must be a number of kilograms, or 0 to clear it.`);
      limitMg = e.limit_kg > 0 ? Math.round(e.limit_kg * 1_000_000) : null;
    }
    const rename = typeof e.rename_to === "string" && e.rename_to.trim() ? e.rename_to.trim().slice(0, MAX_BAG_NAME_LEN) : undefined;
    if (rename && working.some((b) => b !== found && bagKey(b.name) === bagKey(rename))) return fail(`bags[${i}].rename_to: the list already has a bag named "${rename}".`);
    if (found) {
      ops.push({
        t: "updateBag",
        id: found.id,
        patch: {
          ...(rename ? { name: rename } : {}),
          ...(e.kind ? { kind: e.kind as BagKind } : {}),
          ...(personId !== undefined ? { personId } : {}),
          ...(itemId !== undefined ? { itemId } : {}),
          ...(limitMg !== undefined ? { limitMg } : {}),
        },
      });
      if (rename) found.name = rename;
      if (itemId !== undefined) found.itemId = itemId ?? undefined;
    } else {
      if (working.length >= MAX_BAGS) return fail(`A list holds at most ${MAX_BAGS} bags.`);
      const bag: Bag = {
        id: uid(),
        name: (rename ?? e.name.trim()).slice(0, MAX_BAG_NAME_LEN),
        kind: (e.kind as BagKind) ?? "carry-on",
        ...(personId ? { personId } : {}),
        ...(itemId ? { itemId } : {}),
        ...(limitMg ? { limitMg } : {}),
        sortOrder: working.length ? Math.max(...working.map((b) => b.sortOrder)) + 1 : 0,
      };
      ops.push({ t: "addBag", bag });
      working.push(bag);
    }
  }
  const after = await applyOpsByEditHash(hash, ops);
  if (!after) return fail(NO_EDIT_LIST);
  return ok(packResult(after, trustedOrigin(event)));
}

async function packItems(event: H3Event, args: Record<string, unknown>): Promise<ToolResult> {
  const hash = await listHashFor(event, args, "write");
  if (typeof hash !== "string") return hash;
  await rateLimitSubject("mcp-write", hash);
  if (!Array.isArray(args.items) || !args.items.length) return fail("items must be a non-empty array.");
  const snap = await getByEditHash(hash);
  if (!snap) return fail(NO_EDIT_LIST);
  const bags = sortedBags(snap.bags);
  if (!bags.length) return fail("The list has no bags yet. Make them with set_bags first.");
  const byName = new Map(bags.map((b) => [bagKey(b.name), b]));
  const known = bags.map((b) => b.name).join(", ");
  const ops: Op[] = [];
  for (const [i, raw] of args.items.entries()) {
    if (!raw || typeof raw !== "object") return fail(`items[${i}] must be an object.`);
    const e = raw as Record<string, unknown>;
    const row = typeof e.id === "string" ? snap.items.find((x) => x.id === e.id) : undefined;
    if (!row) return fail(`items[${i}]: no row has id "${String(e.id)}". get_list gives every row's id.`);
    if (bags.some((b) => b.itemId === row.id)) return fail(`items[${i}]: "${row.name}" is a bag itself, so it can't go in one.`);
    if (!Array.isArray(e.bags)) return fail(`items[${i}].bags must be an array; [] takes the row out of every bag.`);
    const placements: { bagId: string; qty: number }[] = [];
    for (const [j, share] of e.bags.entries()) {
      const s = (share ?? {}) as Record<string, unknown>;
      const bag = typeof s.bag === "string" ? byName.get(bagKey(s.bag)) : undefined;
      if (!bag) return fail(`items[${i}].bags[${j}]: the list has no bag named "${String(s.bag)}"; it has ${known}.`);
      let qty: number;
      if (s.qty == null) {
        if (e.bags.length > 1) return fail(`items[${i}].bags[${j}]: give a qty for each bag when a row is split.`);
        qty = row.qty;
      } else if (typeof s.qty === "number" && Number.isInteger(s.qty) && s.qty >= 1) qty = s.qty;
      else return fail(`items[${i}].bags[${j}].qty must be a whole number of 1 or more.`);
      placements.push({ bagId: bag.id, qty });
    }
    const sum = placements.reduce((n, p) => n + p.qty, 0);
    if (sum > row.qty) return fail(`items[${i}]: "${row.name}" has qty ${row.qty}, and the bags given hold ${sum}.`);
    ops.push({ t: "setPlacements", id: row.id, placements });
  }
  const after = await applyOpsByEditHash(hash, ops);
  if (!after) return fail(NO_EDIT_LIST);
  return ok(packResult(after, trustedOrigin(event)));
}

const describeTotals = (after: ListSnapshot, origin: string) => describeList(after, origin).totals;

async function updateItems(event: H3Event, args: Record<string, unknown>): Promise<ToolResult> {
  const hash = await listHashFor(event, args, "write");
  if (typeof hash !== "string") return hash;
  await rateLimitSubject("mcp-write", hash);
  if (!Array.isArray(args.items) || !args.items.length) return fail("items must be a non-empty array.");
  const snap = await getByEditHash(hash);
  if (!snap) return fail(NO_EDIT_LIST);
  const book = new FolderBook(snap.folders);
  // rows as they will stand, so two moves into one folder get consecutive places
  const working = snap.items.map((i) => ({ ...i }));
  const ops: Op[] = [];
  const touched: string[] = [];
  const text = (v: unknown, field: string, i: number): string | undefined | Error => {
    if (v == null) return undefined;
    if (typeof v !== "string") return new Error(`items[${i}].${field} must be a string.`);
    return v.trim();
  };
  for (const [i, raw] of args.items.entries()) {
    if (!raw || typeof raw !== "object") return fail(`items[${i}] must be an object.`);
    const e = raw as Record<string, unknown>;
    const row = typeof e.id === "string" ? working.find((x) => x.id === e.id) : undefined;
    if (!row) return fail(`items[${i}]: no row has id "${String(e.id)}". get_list gives every row's id.`);
    const patch: ItemPatch = {};
    const name = text(e.name, "name", i);
    if (name instanceof Error) return fail(name.message);
    if (name !== undefined) {
      if (!name) return fail(`items[${i}].name can't be empty.`);
      patch.name = name;
      // the row keeps its catalog link and weight; live-resolve just stops renaming it
      if (row.catalogItemId != null) patch.nameOverridden = true;
    }
    for (const [field, key] of [["brand", "brand"], ["variant", "variant"], ["note", "description"]] as const) {
      const v = text(e[field], field, i);
      if (v instanceof Error) return fail(v.message);
      if (v !== undefined) patch[key] = v;
    }
    const gearType = text(e.gear_type, "gear_type", i);
    if (gearType instanceof Error) return fail(gearType.message);
    if (gearType !== undefined) {
      patch.commonName = gearType;
      patch.commonNameOverridden = true;
    }
    if (e.qty != null) {
      if (typeof e.qty !== "number" || !Number.isInteger(e.qty) || e.qty < 1 || e.qty > QTY_MAX) return fail(`items[${i}].qty must be a whole number from 1 to ${QTY_MAX}.`);
      patch.qty = e.qty;
    }
    if (e.weight_g != null) {
      if (typeof e.weight_g !== "number" || !(e.weight_g >= 0)) return fail(`items[${i}].weight_g must be a number of grams, 0 or more.`);
      patch.unitWeightMg = Math.round(e.weight_g * 1000);
      if (row.catalogItemId != null) patch.weightOverridden = true;
    }
    if ("classification" in e) {
      if (e.classification !== null && !CLASSIFICATIONS.includes(e.classification as Classification)) return fail(`items[${i}].classification must be base, worn, consumable or null.`);
      patch.classification = e.classification as Classification | null;
    }
    if (e.worn_qty != null) {
      if (typeof e.worn_qty !== "number" || !Number.isInteger(e.worn_qty) || e.worn_qty < 0) return fail(`items[${i}].worn_qty must be a whole number, 0 or more.`);
      patch.wornQty = e.worn_qty;
    }
    let moveTo: Folder | null | undefined;
    if (e.folder != null) {
      if (typeof e.folder !== "string") return fail(`items[${i}].folder must be a folder name, or an empty string to unfile.`);
      if (row.parentId) return fail(`items[${i}]: "${row.name}" is nested under another row and moves with it; move the parent instead.`);
      if (!e.folder.trim()) moveTo = null;
      else {
        const got = book.resolve(e.folder);
        if (typeof got === "string") return fail(got);
        moveTo = got;
      }
    }
    if (!Object.keys(patch).length && moveTo === undefined) return fail(`items[${i}]: nothing to change; give at least one field besides id.`);
    if (Object.keys(patch).length) ops.push({ t: "updateItem", id: row.id, patch });
    if (moveTo !== undefined && (moveTo?.id ?? null) !== row.folderId) {
      const folderId = moveTo?.id ?? null;
      const sortOrder = nextSortOrder(working, folderId);
      ops.push({ t: "moveItem", id: row.id, folderId, sortOrder });
      row.folderId = folderId;
      row.sortOrder = sortOrder;
    }
    touched.push(row.id);
  }
  const before = new Map(snap.items.map((it) => [it.id, it.placements?.reduce((n, p) => n + p.qty, 0) ?? 0]));
  const after = await applyOpsByEditHash(hash, [...book.made.map((folder): Op => ({ t: "addFolder", folder })), ...ops]);
  if (!after) return fail(NO_EDIT_LIST);
  const origin = trustedOrigin(event);
  const bagName = new Map((after.bags ?? []).map((b) => [b.id, b.name]));
  const folderName = new Map(after.folders.map((f) => [f.id, f.name]));
  const updated = [...new Set(touched)].flatMap((id) => {
    const it = after.items.find((x) => x.id === id);
    if (!it) return [];
    const placed = it.placements?.reduce((n, p) => n + p.qty, 0) ?? 0;
    return [{
      id,
      display_name: itemDisplayName(it.brand, it.name, it.variant),
      qty: it.qty,
      folder: it.folderId ? (folderName.get(it.folderId) ?? null) : null,
      ...(it.placements?.length ? { in_bags: it.placements.map((p) => ({ bag: bagName.get(p.bagId) ?? "", qty: p.qty })) } : {}),
      ...(placed < (before.get(id) ?? 0) ? { bags_trimmed: true } : {}),
    }];
  });
  return ok({ updated, folders_made: book.made.map((f) => f.name), share_link: `${origin}/s/${after.shareCode}`, totals: describeTotals(after, origin) });
}

async function removeItems(event: H3Event, args: Record<string, unknown>): Promise<ToolResult> {
  const hash = await listHashFor(event, args, "write");
  if (typeof hash !== "string") return hash;
  await rateLimitSubject("mcp-write", hash);
  if (!Array.isArray(args.ids) || !args.ids.length || !args.ids.every((x) => typeof x === "string")) return fail("ids must be a non-empty array of row ids.");
  const snap = await getByEditHash(hash);
  if (!snap) return fail(NO_EDIT_LIST);
  const wanted = [...new Set(args.ids as string[])];
  const byId = new Map(snap.items.map((i) => [i.id, i]));
  const missing = wanted.filter((id) => !byId.has(id));
  const present = wanted.filter((id) => byId.has(id));
  // a bag's own row is its empty weight; dropping it silently would leave a bag that
  // weighs nothing, so it's the caller's to unlink first (also a parent of one)
  for (const id of present) {
    const doomed = [id, ...snap.items.filter((c) => c.parentId === id).map((c) => c.id)];
    const bag = (snap.bags ?? []).find((b) => b.itemId && doomed.includes(b.itemId));
    if (bag) return fail(`"${byId.get(bag.itemId!)!.name}" is the bag "${bag.name}" itself. Remove the bag with set_bags (remove: true) or unlink it (row_id: ""), then remove the row.`);
  }
  const removed: { id: string; display_name: string; nested_under: string | null }[] = [];
  const seen = new Set<string>();
  for (const id of present) {
    const it = byId.get(id)!;
    // a child whose parent is also being removed goes with the parent
    if (it.parentId && present.includes(it.parentId)) continue;
    for (const r of [it, ...snap.items.filter((c) => c.parentId === id)]) {
      if (seen.has(r.id)) continue;
      seen.add(r.id);
      removed.push({ id: r.id, display_name: itemDisplayName(r.brand, r.name, r.variant), nested_under: r.id === id ? null : id });
    }
  }
  const ops: Op[] = present.filter((id) => !(byId.get(id)!.parentId && present.includes(byId.get(id)!.parentId!))).map((id): Op => ({ t: "removeItem", id }));
  const origin = trustedOrigin(event);
  if (!ops.length) {
    return ok({ removed: [], missing, share_link: `${origin}/s/${snap.shareCode}`, totals: describeTotals(snap, origin) });
  }
  const after = await applyOpsByEditHash(hash, ops);
  if (!after) return fail(NO_EDIT_LIST);
  return ok({ removed, missing, share_link: `${origin}/s/${after.shareCode}`, totals: describeTotals(after, origin) });
}

const EMPTY_PLAN: TripPlan = { segments: [], docs: [], places: [] };
const PLAN_LISTS = ["segments", "docs", "places"] as const;

async function getPlan(event: H3Event, args: Record<string, unknown>): Promise<ToolResult> {
  const hash = await listHashFor(event, args, "read");
  if (typeof hash !== "string") return hash;
  await rateLimitSubject("mcp-read", hash);
  const plan = await getPlanByEditHash(hash);
  if (plan === null) return fail(NO_EDIT_LIST);
  return ok({ plan: plan ?? EMPTY_PLAN, created: [], missing: [] });
}

async function setPlan(event: H3Event, args: Record<string, unknown>): Promise<ToolResult> {
  const hash = await listHashFor(event, args, "write");
  if (typeof hash !== "string") return hash;
  await rateLimitSubject("mcp-write", hash);
  if (!PLAN_LISTS.some((k) => Array.isArray(args[k]) && (args[k] as unknown[]).length) && args.tz === undefined) return fail("Give at least one entry in segments, docs or places, or a tz.");
  const current = await getPlanByEditHash(hash);
  if (current === null) return fail(NO_EDIT_LIST);
  const plan: TripPlan = structuredClone(current ?? EMPTY_PLAN);
  const created: { list: (typeof PLAN_LISTS)[number]; id: string; title: string }[] = [];
  for (const key of PLAN_LISTS) {
    const given = args[key];
    if (given == null) continue;
    if (!Array.isArray(given)) return fail(`${key} must be an array.`);
    const arr = plan[key] as unknown as Record<string, unknown>[];
    for (const [i, raw] of given.entries()) {
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) return fail(`${key}[${i}] must be an object.`);
      const e = { ...(raw as Record<string, unknown>) };
      // null clears an optional field; `end` keeps null as its own meaning
      for (const [k, v] of Object.entries(e)) if (v === null && !(key === "segments" && (k === "end" || k === "from" || k === "to"))) e[k] = undefined;
      const at = typeof e.id === "string" && e.id ? arr.findIndex((x) => x.id === e.id) : -1;
      if (at >= 0) {
        const merged = { ...arr[at], ...e };
        for (const [k, v] of Object.entries(merged)) if (v === undefined) delete merged[k];
        arr[at] = merged;
      } else {
        const id = typeof e.id === "string" && e.id ? e.id : uid();
        const entry: Record<string, unknown> = { ...e, id, sortOrder: typeof e.sortOrder === "number" ? e.sortOrder : arr.reduce((m, x) => Math.max(m, Number(x.sortOrder) + 1 || 0), 0) };
        // what makes an entry at all, said up front rather than dropped by the normalizer
        if (key === "segments" && (typeof entry.start !== "string" || Number.isNaN(Date.parse(entry.start)))) return fail(`segments[${i}] needs a start time, ISO 8601 with its offset: 2026-11-22T09:00:00-08:00.`);
        if (key === "places" && (typeof entry.name !== "string" || !entry.name.trim())) return fail(`places[${i}] needs a name.`);
        arr.push(entry);
        created.push({ list: key, id, title: String(entry.title ?? entry.name ?? "") });
      }
    }
  }
  if (typeof args.tz === "string" && args.tz.trim()) plan.tz = args.tz.trim();
  else if (args.tz === null) delete plan.tz;
  const after = await setPlanByEditHash(hash, plan);
  if (after === null) return fail(NO_EDIT_LIST);
  await pushPlanChangeAfter(event, hash, current, after);
  return ok({ plan: after ?? EMPTY_PLAN, created, missing: [] });
}

async function removePlanItems(event: H3Event, args: Record<string, unknown>): Promise<ToolResult> {
  const hash = await listHashFor(event, args, "write");
  if (typeof hash !== "string") return hash;
  await rateLimitSubject("mcp-write", hash);
  if (!Array.isArray(args.ids) || !args.ids.length || !args.ids.every((x) => typeof x === "string")) return fail("ids must be a non-empty array of plan entry ids.");
  const current = await getPlanByEditHash(hash);
  if (current === null) return fail(NO_EDIT_LIST);
  const plan: TripPlan = structuredClone(current ?? EMPTY_PLAN);
  const ids = new Set(args.ids as string[]);
  const found = new Set<string>();
  for (const key of PLAN_LISTS) {
    (plan[key] as { id: string }[]) = (plan[key] as { id: string }[]).filter((x) => {
      if (!ids.has(x.id)) return true;
      found.add(x.id);
      return false;
    });
  }
  const missing = [...ids].filter((id) => !found.has(id));
  if (!found.size) return ok({ plan: current ?? EMPTY_PLAN, created: [], missing });
  const after = await setPlanByEditHash(hash, plan);
  if (after === null) return fail(NO_EDIT_LIST);
  await pushPlanChangeAfter(event, hash, current, after);
  return ok({ plan: after ?? EMPTY_PLAN, created: [], missing });
}

/** The trip's other people hear about a plan change that matters to them (push.ts):
 *  everyone on the trip but the connector's own account, when it carries one. Never
 *  fails the tool: the plan has already changed. */
async function pushPlanChangeAfter(event: H3Event, hash: string, before: TripPlan | undefined, after: TripPlan | undefined): Promise<void> {
  await deferPush(event, async () => {
    const access = await connectorAccount(event);
    const actor = typeof access === "object" ? access.userId : null;
    await pushPlanChange(await useAccountDb(), hash, before, after, actor);
  });
}

async function notifyTrip(event: H3Event, args: Record<string, unknown>): Promise<ToolResult> {
  const where = `${trustedOrigin(event)}/account`;
  const access = await connectorAccount(event);
  if (access === "missing") return fail(`Notifying a trip's people needs this connector to carry the owner's access token. Make a read-and-write one at ${where} under Assistant access.`);
  if (access === "revoked") return fail(`That access token doesn't open an account any more; it may have been revoked. Make a new one at ${where}.`);
  if (access.scope !== "write") return fail(`This access token can only read. Make a read-and-write one at ${where} to notify a trip's people.`);
  const code = shareCodeFrom(args.share_code);
  if (!code) return fail(NO_SHARE);
  const to = args.to ?? "all";
  if (to !== "all" && to !== "members") return fail('to must be "members" or "all".');
  const notice = parseNotice({ title: args.title, body: args.body, segmentId: args.segment_id });
  if (typeof notice === "string") return fail(notice.replace("segmentId", "segment_id") + ".");
  const db = await useAccountDb();
  const hash = await claimedEditHash(db, access.userId, code);
  if (!hash) return fail("That list isn't saved to this connector's account (list_my_lists names the ones that are). Only an account holding the list can notify its people.");
  await rateLimitSubject("push-notify", `app:${access.userId}`);
  const plan = await getPlanByEditHash(hash, db);
  const sent = await pushNotice(db, hash, notice, access.userId, to, plan);
  if (!sent) return fail(NO_EDIT_LIST);
  return ok({ recipients: sent.recipients, delivered: sent.delivered });
}

async function setTrip(event: H3Event, args: Record<string, unknown>): Promise<ToolResult> {
  const hash = await listHashFor(event, args, "write");
  if (typeof hash !== "string") return hash;
  await rateLimitSubject("mcp-write", hash);
  const meta = tripMeta(args);
  if (typeof meta === "string") return fail(meta);
  if (!Object.keys(meta).length) return fail("Nothing to set: give a title, unit, start_date, end_date, trail_url, trail_label or trail_distance_km.");
  const after = await applyOpsByEditHash(hash, [{ t: "setMeta", patch: meta as Extract<Op, { t: "setMeta" }>["patch"] }]);
  if (!after) return fail(NO_EDIT_LIST);
  const origin = trustedOrigin(event);
  const described = describeList(after, origin);
  return ok({
    title: described.title,
    unit: described.unit,
    dates: described.dates ?? null,
    trail: described.trail ?? null,
    share_link: described.share_link,
  });
}

// ---- the account: My Gear and list_my_lists ----------------------------------------
// The part of this server that is about an ACCOUNT rather than a link (create_list
// also files its new list under the token's account, when there is one, and
// listHashFor opens a claimed list by share code for it). A list's
// capability travels in the arguments; gear has none to travel, so the connector is
// configured once with an access token (server/utils/accessTokens.ts) and every call
// carries it as `Authorization: Bearer …`. A missing or dead token is answered inside
// the tool's result, never as a 401: the route's rule stands (mcp.post.ts), and an
// anonymous connector keeps every list tool it had.

interface GearAccess {
  db: Db;
  userId: number;
  /** null until the account's first piece of gear — vaults are minted lazily */
  vaultId: number | null;
}

/** Whose account the connector's access token opens and with what scope; "missing"
 *  when it carries none, "revoked" when the one it carries opens nothing. */
async function connectorAccount(event: H3Event): Promise<{ userId: number; scope: AccessScope } | "missing" | "revoked"> {
  const raw = accessTokenFrom(event);
  if (!raw) return "missing";
  return (await resolveAccessToken(await useAccountDb(), raw)) ?? "revoked";
}

async function membersTool(event: H3Event, args: Record<string, unknown>, action: "list" | "add" | "remove"): Promise<ToolResult> {
  const where = `${trustedOrigin(event)}/account`;
  const access = await connectorAccount(event);
  if (access === "missing") return fail(`A trip's members need this connector to carry the owner's access token. Make one at ${where} under Assistant access.`);
  if (access === "revoked") return fail(`That access token doesn't open an account any more; it may have been revoked. Make a new one at ${where}.`);
  if (action !== "list" && access.scope !== "write") return fail(`This access token can only read. Make a read-and-write one at ${where} to change a trip's members.`);
  const code = shareCodeFrom(args.share_code);
  if (!code) return fail(NO_SHARE);
  await rateLimitSubject(action === "list" ? "mcp-read" : "mcp-write", `members:${access.userId}`);
  const db = await useAccountDb();
  const notOwner = "That list isn't saved to this connector's account (list_my_lists names the ones that are). Only an account holding the list can choose its members.";
  if (action === "add") {
    const r = await addListMember(db, access.userId, code, args.email);
    if (r === "not-owner") return fail(notOwner);
    if (r === "bad-email") return fail("That isn't an email address.");
    if (r === "no-account") return fail("No Pack account signs in with that email yet. Ask them to sign in once at the site with it, then add them again.");
    if (r === "self") return fail("That's this account; it already holds the list.");
    if (r === "full") return fail(`A list has at most ${MAX_LIST_MEMBERS} members.`);
  } else if (action === "remove") {
    const r = await removeListMember(db, access.userId, code, args.email);
    if (r === "not-owner") return fail(notOwner);
    if (!r) return fail("That email isn't a member of this list.");
  }
  const members = await listMemberEmails(db, access.userId, code);
  if (members === null) return fail(notOwner);
  return ok({ members: members.map((email) => ({ email })) });
}

async function listMyLists(event: H3Event): Promise<ToolResult> {
  const where = `${trustedOrigin(event)}/account`;
  const access = await connectorAccount(event);
  if (access === "missing") return fail(`Your lists need this connector to carry the account's access token. Make one at ${where} under Assistant access, then add it to the connector as the header "Authorization: Bearer <token>".`);
  if (access === "revoked") return fail(`That access token doesn't open an account any more; it may have been revoked. Make a new one at ${where}.`);
  await rateLimitSubject("mcp-read", `lists:${access.userId}`);
  const origin = trustedOrigin(event);
  const rows = await claimedListSummaries(await useAccountDb(), access.userId);
  return ok({
    lists: rows.map((r) => ({
      share_code: r.shareCode,
      share_link: `${origin}/s/${r.shareCode}`,
      title: r.title,
      start_date: r.startDate,
      end_date: r.endDate,
      item_count: r.itemCount,
      version: r.version,
      updated_at: r.updatedAt,
    })),
  });
}

/** The connector's account and its vault, or the sentence saying why not. */
async function gearAccess(event: H3Event, need: AccessScope): Promise<GearAccess | string> {
  const where = `${trustedOrigin(event)}/account`;
  const access = await connectorAccount(event);
  if (access === "missing") return `My Gear needs this connector to carry the account's access token. Make one at ${where} under Assistant access, then add it to the connector as the header "Authorization: Bearer <token>".`;
  if (access === "revoked") return `That access token doesn't open an account any more; it may have been revoked. Make a new one at ${where}.`;
  if (need === "write" && access.scope !== "write") return `This access token can only read. Make a read-and-write one at ${where} to change My Gear.`;
  // per account, like the list tools are per list: one busy assistant spends its own
  // budget and nobody else's, whatever address it calls from
  await rateLimitSubject(need === "write" ? "mcp-write" : "mcp-read", `gear:${access.userId}`);
  const db = await useVaultDb();
  return { db, userId: access.userId, vaultId: await touchVaultByUser(db, access.userId) };
}

const NO_GEAR = "No gear in My Gear has that id. list_my_gear gives the ids.";

/** a folder name as a lookup key: the page treats "Shelter" and "shelter" as one */
const folderKey = (name: string) => tidyText(name).toLowerCase();

/** Folder ids for these names, matched case-insensitively against the folders the
 *  vault has and made for the rest. A name past the folder ceiling has no id. */
async function gearFolderIds(db: Db, vaultId: number, names: string[]): Promise<Map<string, number>> {
  const out = new Map((await listVaultFolders(db, vaultId)).map((f) => [folderKey(f.name), f.id]));
  const missing = [...new Set(names.filter((n) => n && !out.has(folderKey(n))).map((n) => tidyText(n).slice(0, MAX_FOLDER_NAME_LEN)))];
  if (missing.length) {
    const made = await ensureVaultFolders(db, vaultId, missing);
    for (const [name, id] of made) out.set(folderKey(name), id);
  }
  return out;
}

/** One piece of gear as the tools hand it back: a whitelist, like describeList. */
/** What describeGear needs beyond the row: folder names, and kit names for in_kits. */
interface GearNames {
  folders: Map<number, string>;
  kits: Map<number, { brand?: string; name: string; variant?: string }>;
}

async function gearNames(db: Db, vaultId: number): Promise<GearNames> {
  const [folders, kits] = await Promise.all([folderNames(db, vaultId), listVaultKitNames(db, vaultId)]);
  return { folders, kits };
}

function inKits(e: VaultEntry, kits: GearNames["kits"]): { id: number; display_name: string }[] {
  return (e.inKits ?? []).flatMap((id) => {
    const k = kits.get(id);
    return k ? [{ id, display_name: itemDisplayName(k.brand ?? null, k.name, k.variant ?? null) }] : [];
  });
}

function describeGear(e: VaultEntry, { folders, kits }: GearNames): Record<string, unknown> {
  return {
    id: e.id,
    display_name: itemDisplayName(e.brand ?? null, e.name, e.variant ?? null),
    name: e.name,
    brand: e.brand ?? null,
    variant: e.variant ?? null,
    gear_type: e.commonName ?? null,
    weight_g: grams(e.weightMg),
    kind: e.kind ?? "piece",
    own_weight_g: e.kind === "kit" ? grams(e.ownWeightMg ?? 0) : null,
    parts: (e.parts ?? []).map((p) => ({
      id: p.id,
      display_name: itemDisplayName(p.brand ?? null, p.name, p.variant ?? null),
      qty: p.qty,
      weight_g: grams(p.weightMg),
      removed: !!p.removed,
    })),
    in_kits: inKits(e, kits),
    classification: e.classification ?? null,
    kcal: e.kcal ?? null,
    note: e.description ?? null,
    price: e.priceCents != null ? e.priceCents / 100 : null,
    currency: e.currency ?? null,
    product_url: e.productUrl ?? null,
    folder: e.folderId != null ? (folders.get(e.folderId) ?? null) : null,
    times_used: e.timesSeen,
    last_used: e.lastUsedAt,
  };
}

async function folderNames(db: Db, vaultId: number): Promise<Map<number, string>> {
  return new Map((await listVaultFolders(db, vaultId)).map((f) => [f.id, f.name]));
}

/**
 * A tool's gear fields as the vault's own patch vocabulary, plus the folder by name.
 * Absent stays absent and null stays null, so the one function serves add (where the
 * repo ignores a null) and update (where null clears). Values are only typed here;
 * capping and tidying are the repo's, the same rules /gear's own writes get.
 */
function gearWrite(raw: unknown): { patch: Record<string, unknown>; folder?: string } {
  const r = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const patch: Record<string, unknown> = {};
  const text = (from: string, to: string) => {
    if (typeof r[from] === "string" || r[from] === null) patch[to] = r[from];
  };
  text("name", "name");
  text("brand", "brand");
  text("variant", "variant");
  text("gear_type", "commonName");
  text("note", "description");
  text("product_url", "productUrl");
  if (typeof r.weight_g === "number" && Number.isFinite(r.weight_g) && r.weight_g >= 0) patch.weightMg = Math.round(r.weight_g * 1000);
  if (r.classification === null || CLASSIFICATIONS.includes(r.classification as Classification)) patch.classification = r.classification;
  if (r.kcal === null || (typeof r.kcal === "number" && Number.isFinite(r.kcal))) patch.kcal = r.kcal;
  if (r.price === null) patch.priceCents = null;
  else if (typeof r.price === "number" && Number.isFinite(r.price) && r.price >= 0) {
    patch.priceCents = Math.round(r.price * 100);
    if (typeof r.currency === "string") patch.currency = r.currency.trim().toUpperCase();
  }
  return { patch, folder: typeof r.folder === "string" ? r.folder.trim() : undefined };
}

async function listMyGear(event: H3Event, args: Record<string, unknown>): Promise<ToolResult> {
  const access = await gearAccess(event, "read");
  if (typeof access === "string") return fail(access);
  const query = typeof args.query === "string" ? args.query.trim().slice(0, 100) : "";
  if (query && query.length < 2) return fail("Give at least two characters to search for, or no query for all of it.");
  const limit = clampInt(args.limit, 1, GEAR_PAGE_MAX, GEAR_PAGE_DEFAULT);
  const offset = clampInt(args.offset, 0, GEAR_PAGE_MAX, 0);
  if (access.vaultId == null) return ok({ gear: [], folders: [], total: 0, offset });
  const { db, vaultId } = access;
  const [rows, folders, kits] = await Promise.all([
    query ? searchVaultItems(db, vaultId, query, GEAR_PAGE_MAX) : listVaultItems(db, vaultId),
    listVaultFolders(db, vaultId),
    listVaultKitNames(db, vaultId),
  ]);
  let matched = rows;
  if (typeof args.folder === "string") {
    const want = args.folder.trim();
    if (want) {
      const ids = new Set(folders.filter((f) => folderKey(f.name) === folderKey(want)).map((f) => f.id));
      if (!ids.size) return fail(`No folder is called "${want}". The folders are: ${folders.map((f) => f.name).join(", ") || "none yet"}.`);
      matched = rows.filter((r) => r.folderId != null && ids.has(r.folderId));
    } else {
      matched = rows.filter((r) => r.folderId == null);
    }
  }
  const names: GearNames = { folders: new Map(folders.map((f) => [f.id, f.name])), kits };
  return ok({
    gear: matched.slice(offset, offset + limit).map((r) => describeGear(r, names)),
    folders: folders.map((f) => f.name),
    total: matched.length,
    offset,
  });
}

async function addMyGear(event: H3Event, args: Record<string, unknown>): Promise<ToolResult> {
  const access = await gearAccess(event, "write");
  if (typeof access === "string") return fail(access);
  const items = Array.isArray(args.items) ? args.items : [];
  if (!items.length) return fail("Give at least one piece of gear in items.");
  if (items.length > GEAR_ADD_MAX) return fail(`At most ${GEAR_ADD_MAX} in one call; send the rest in another.`);
  const writes = items.map(gearWrite);
  const named = (w: (typeof writes)[number]) => typeof w.patch.name === "string" && w.patch.name.trim() !== "";
  // nothing nameable, nothing minted: an empty add never brings a vault into being
  if (!writes.some(named)) return fail("Every piece of gear needs a name.");
  const { db, userId } = access;
  const vaultId = access.vaultId ?? (await mintVault(db, userId));
  const folderIds = await gearFolderIds(db, vaultId, writes.filter(named).map((w) => w.folder ?? ""));

  const results: { index: number; status: string; entry?: VaultEntry }[] = [];
  for (const [index, w] of writes.entries()) {
    if (!named(w)) {
      results.push({ index, status: "invalid" });
      continue;
    }
    const folderId = w.folder ? (folderIds.get(folderKey(w.folder)) ?? null) : null;
    const res = await applyVaultItemOp(db, vaultId, { t: "add", ...w.patch, folderId } as VaultItemOp);
    if (!res) results.push({ index, status: "invalid" });
    else if ("refused" in res) results.push({ index, status: res.refused === "duplicate" ? "already_have" : "full" });
    else results.push({ index, status: "added", entry: res.item });
  }
  const names = await gearNames(db, vaultId);
  return ok({
    added: results.filter((r) => r.status === "added").length,
    results: results.map(({ entry, ...r }) => (entry ? { ...r, item: describeGear(entry, names) } : r)),
  });
}

async function updateMyGear(event: H3Event, args: Record<string, unknown>): Promise<ToolResult> {
  const access = await gearAccess(event, "write");
  if (typeof access === "string") return fail(access);
  if (!isSerialId(args.id)) return fail("Give the gear's id, from list_my_gear.");
  const id = args.id;
  const { patch, folder } = gearWrite(args);
  if (patch.name === null || patch.name === "") return fail("A name can be changed but not cleared.");
  if (!Object.keys(patch).length && folder === undefined) return fail("Nothing to change: give at least one field.");
  if (access.vaultId == null) return fail(NO_GEAR);
  const { db, vaultId } = access;
  // checked first, so a bad id can't leave a new folder behind
  const before = await getVaultItem(db, vaultId, id);
  if (!before) return fail(NO_GEAR);
  // A kit's weight_g is its parts' total. An assistant writing a total back would set
  // the kit's own weight to it and count every part twice, so it is refused, whole.
  if (before.kind === "kit" && patch.weightMg !== undefined) {
    return fail("This is a kit; its weight is the sum of its parts. Change a part's weight instead. Nothing was changed.");
  }

  if (Object.keys(patch).length) {
    const res = await applyVaultItemOp(db, vaultId, { t: "edit", id, patch } as VaultItemOp);
    if (!res || "refused" in res) return fail("That change wouldn't leave valid gear; nothing was changed.");
  }
  if (folder !== undefined) {
    const folderId = folder ? ((await gearFolderIds(db, vaultId, [folder])).get(folderKey(folder)) ?? null) : null;
    if (folder && folderId == null) return fail("My Gear has as many folders as it can hold; move it into one that exists.");
    if (!(await applyVaultFolderOp(db, vaultId, { t: "move", itemId: id, folderId }))) return fail(NO_GEAR);
  }
  const after = await getVaultItem(db, vaultId, id);
  if (!after) return fail(NO_GEAR);
  return ok({ item: describeGear(after, await gearNames(db, vaultId)) });
}

async function setKitPartsTool(event: H3Event, args: Record<string, unknown>): Promise<ToolResult> {
  const access = await gearAccess(event, "write");
  if (typeof access === "string") return fail(access);
  if (!isSerialId(args.id)) return fail("Give the kit's id, from list_my_gear.");
  if (!Array.isArray(args.parts)) return fail("Give parts: the pieces' ids from list_my_gear, each with an optional qty. An empty list turns a kit back into a piece.");
  if (args.parts.length > VAULT_KIT_PARTS_MAX) return fail(`A kit holds at most ${VAULT_KIT_PARTS_MAX} parts.`);
  const parts = args.parts.map((p) => {
    const r = (p && typeof p === "object" ? p : {}) as Record<string, unknown>;
    return { id: r.id as number, qty: typeof r.qty === "number" ? r.qty : undefined };
  });
  const own = args.own_weight_g;
  const ownWeightMg = typeof own === "number" && Number.isFinite(own) && own >= 0 ? Math.round(own * 1000) : 0;
  if (access.vaultId == null) return fail(NO_GEAR);
  const { db, vaultId } = access;
  const res = await applyVaultItemOp(db, vaultId, { t: "kit", id: args.id, parts, ownWeightMg });
  if (!res || "refused" in res) {
    return fail("Nothing was changed. Every part must be a piece of this account's gear (not a kit, not the kit itself), the kit can't be part of another kit, and an empty parts list only works on a kit. list_my_gear shows ids, kinds and in_kits.");
  }
  return ok({ item: describeGear(res.item, await gearNames(db, vaultId)) });
}

async function removeMyGear(event: H3Event, args: Record<string, unknown>): Promise<ToolResult> {
  const access = await gearAccess(event, "write");
  if (typeof access === "string") return fail(access);
  if (!isSerialId(args.id)) return fail("Give the gear's id, from list_my_gear.");
  const restore = args.restore === true;
  const done =
    access.vaultId != null &&
    (restore
      ? await restoreVaultItem(access.db, access.vaultId, args.id)
      : await removeVaultItem(access.db, access.vaultId, args.id));
  if (!done) return fail(restore ? "No removed gear has that id." : `${NO_GEAR} It may already be removed.`);
  // which kits just got lighter (or heavier again), so the assistant can say so
  const after = await getVaultItem(access.db, access.vaultId!, args.id);
  const kits = after?.inKits?.length ? await listVaultKitNames(access.db, access.vaultId!) : new Map();
  return ok({ id: args.id, status: restore ? "restored" : "removed", in_kits: after ? inKits(after, kits) : [] });
}
