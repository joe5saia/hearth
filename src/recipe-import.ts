import { Effect, Option, Schema, Scope, Stream } from "effect";
import { HttpClient, HttpClientError, HttpClientResponse } from "effect/http";
import { decodeHTML } from "entities";
import ipaddr from "ipaddr.js";
import type { Unit } from "./domain";
import { privateHttp } from "./observability";

/** An application-authored import failure whose message is safe for household members. */
export class RecipeImportError extends Schema.TaggedError<RecipeImportError>()("RecipeImportError", {
  message: Schema.String,
}) {}

const unreadable = () =>
  new RecipeImportError({
    message: "The recipe page couldn’t be read. Try an unlocked share link or add the recipe manually.",
  });

interface RecipeStep {
  readonly text?: string | undefined;
  readonly itemListElement?: readonly (string | RecipeStep)[] | undefined;
}

const Step: Schema.Codec<RecipeStep> = Schema.Struct({
  text: Schema.optional(Schema.String),
  itemListElement: Schema.optional(Schema.Array(Schema.Union([Schema.String, Schema.suspend(() => Step)]))),
}).check(Schema.makeFilter((step) => Boolean(plainText(step.text ?? "") || step.itemListElement?.length)));

const Instructions = Schema.Union([Schema.String, Step, Schema.Array(Schema.Union([Schema.String, Step]))]);

const Image = Schema.Union([Schema.String, Schema.Struct({ url: Schema.String })]);

// Optional publisher metadata is decoded independently: a malformed photo or time
// must not invalidate otherwise complete ingredients and instructions.
const OptionalText = Schema.optional(Schema.String).pipe(
  Schema.catchDecoding(() => Effect.succeed(Option.some(undefined))),
);

const RecipeData = Schema.Struct({
  "@type": Schema.Union([Schema.Literal("Recipe"), Schema.Array(Schema.String)]),
  name: Schema.String,
  description: OptionalText,
  recipeYield: Schema.optional(
    Schema.Union([Schema.String, Schema.Number, Schema.Array(Schema.String)]),
  ).pipe(Schema.catchDecoding(() => Effect.succeed(Option.some(undefined)))),
  totalTime: OptionalText,
  prepTime: OptionalText,
  cookTime: OptionalText,
  image: Schema.optional(Schema.Union([Image, Schema.Array(Image)])).pipe(
    Schema.catchDecoding(() => Effect.succeed(Option.some(undefined))),
  ),
  recipeIngredient: Schema.Array(Schema.String),
  recipeInstructions: Instructions,
});

const Graph = Schema.Struct({ "@graph": Schema.Array(Schema.Unknown) });

interface ProseNode {
  readonly type: string;
  readonly text?: string | undefined;
  readonly content?: readonly ProseNode[] | undefined;
}

const ProseNode: Schema.Codec<ProseNode> = Schema.Struct({
  type: Schema.String,
  text: Schema.optional(Schema.String),
  content: Schema.optional(Schema.Array(Schema.suspend(() => ProseNode))),
});

const NytPage = Schema.Struct({
  props: Schema.Struct({
    pageProps: Schema.Struct({
      scoopRecipe: Schema.Struct({ ingredients: Schema.Struct({ doc: ProseNode }) }),
    }),
  }),
});

const plainText = (text: string) =>
  decodeHTML(text.replace(/<[^>]*>/g, " "))
    .replace(/\s+/g, " ")
    .trim();

const unitNames = new Map<string, Unit>(
  Object.entries({
    teaspoons: "tsp",
    teaspoon: "tsp",
    tsp: "tsp",
    tablespoons: "tbsp",
    tablespoon: "tbsp",
    tbsp: "tbsp",
    cups: "cup",
    cup: "cup",
    pounds: "lb",
    pound: "lb",
    lb: "lb",
    lbs: "lb",
    ounces: "oz",
    ounce: "oz",
    oz: "oz",
    grams: "g",
    gram: "g",
    g: "g",
    kilograms: "kg",
    kilogram: "kg",
    kg: "kg",
    milliliters: "ml",
    ml: "ml",
    liters: "l",
    liter: "l",
    l: "l",
    bunches: "bunch",
    bunch: "bunch",
    cans: "can",
    can: "can",
    pinch: "pinch",
    slices: "slice",
    slice: "slice",
  } satisfies Record<string, Unit>),
);

const fractions = new Map(
  Object.entries({
    "¼": "1/4",
    "½": "1/2",
    "¾": "3/4",
    "⅓": "1/3",
    "⅔": "2/3",
    "⅛": "1/8",
    "⅜": "3/8",
    "⅝": "5/8",
    "⅞": "7/8",
  }),
);

/** Keeps ambiguous ingredient wording intact and flags it for quantity/unit review. */
export function parseIngredient(line: string) {
  const original = plainText(line);

  const normalized = original
    .replace(/[¼½¾⅓⅔⅛⅜⅝⅞]/g, (value) => ` ${fractions.get(value)}`)
    .replace(/⁄/g, "/")
    .trim();

  const match = normalized.match(/^(\d+\s+\d+\/\d+|\d+\/\d+|\d+(?:\.\d+)?)\s+(.+)$/);
  const pinch = original.match(/^pinch\s+(.+)$/i);

  if (pinch) return { ingredient: { quantity: 1, unit: "pinch" as const, name: pinch[1] }, review: false };

  if (!match) return { ingredient: { quantity: 1, unit: "each" as const, name: original }, review: true };

  const amount = match[1].split(/\s+/).reduce((sum, part) => {
    const [numerator, denominator = "1"] = part.split("/");

    return sum + Number(numerator) / Number(denominator);
  }, 0);

  // Only normalize the leading amount; keep fractions in preparation notes intact.
  const rest = original.replace(/^[\d\s./⁄¼½¾⅓⅔⅛⅜⅝⅞]+/, "").trim();

  // Ranges, arithmetic and alternative measures need review rather than a guessed amount.
  // Match numeric additions, not notes such as "plus more for serving".
  if (
    !Number.isFinite(amount) ||
    amount <= 0 ||
    /^(?:to\s|[-–])/i.test(rest) ||
    /\b(?:plus|minus)\s+\d/i.test(normalized) ||
    /^[a-z.]+\s*\/\s*\d/i.test(match[2])
  )
    return { ingredient: { quantity: 1, unit: "each" as const, name: original }, review: true };
  const [word] = rest.split(/\s+/);
  const unit = unitNames.get(word.toLowerCase().replace(/\.$/, ""));
  const garlic = rest.match(/^(?:garlic cloves?\b|cloves?\s+(?:of\s+)?garlic\b)(.*)$/i);
  const name = garlic ? `garlic${garlic[1]}` : unit ? rest.slice(word.length).trim() : rest;

  if (!name) return { ingredient: { quantity: 1, unit: "each" as const, name: original }, review: true };

  return {
    ingredient: {
      quantity: amount,
      unit: garlic ? ("clove" as const) : (unit ?? ("each" as const)),
      name,
    },
    review: false,
  };
}

/** Accepts credential-free HTTPS public hostnames, never IP literals or local names. DNS is checked before fetching. */
export function recipeUrl(source: string): URL {
  let url: URL;

  try {
    url = new URL(source);
  } catch {
    throw new RecipeImportError({ message: "Use an HTTPS recipe link from a public website." });
  }

  if (
    url.protocol !== "https:" ||
    url.port ||
    url.username ||
    url.password ||
    !/^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,63}$/.test(url.hostname) ||
    /(?:^|\.)(?:localhost|local|internal|home|lan|test|invalid|example|onion)$/.test(url.hostname)
  )
    throw new RecipeImportError({ message: "Use an HTTPS recipe link from a public website." });

  return url;
}

const DnsResponse = Schema.Struct({
  Status: Schema.Literal(0),
  Answer: Schema.optional(Schema.Array(Schema.Struct({ type: Schema.Number, data: Schema.String }))),
});

// Checks both address families, including CNAME answers, before every redirect hop. Workers' public fetch
// is the network boundary; do not attach a private-network/VPC binding here.
const publicHost = Effect.fn("recipe.public_host")(function* (
  client: HttpClient.HttpClient.With<HttpClientError.HttpClientError, Scope.Scope>,
  url: URL,
) {
  const answers = yield* Effect.forEach(
    ["A", "AAAA"],
    (type) =>
      client
        .get(`https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(url.hostname)}&type=${type}`, {
          headers: { Accept: "application/dns-json" },
        })
        .pipe(
          Effect.flatMap(HttpClientResponse.schemaBodyJson(DnsResponse)),
          Effect.map((dns) => dns.Answer ?? []),
        ),
    { concurrency: 2 },
  );

  const addresses = answers.flat().filter((answer) => answer.type === 1 || answer.type === 28);

  if (
    !addresses.length ||
    addresses.some(({ data }) => !ipaddr.isValid(data) || ipaddr.parse(data).range() !== "unicast")
  )
    return yield* unreadable();
});

function durationMinutes(value = "") {
  const duration = value.match(
    /^P(?:0Y)?(?:0M)?(?:(\d+(?:\.\d+)?)D)?(?:T(?:(\d+(?:\.\d+)?)H)?(?:(\d+(?:\.\d+)?)M)?(?:(\d+(?:\.\d+)?)S)?)?$/i,
  );

  return duration
    ? Math.ceil(
        Number(duration[1] ?? 0) * 1440 +
          Number(duration[2] ?? 0) * 60 +
          Number(duration[3] ?? 0) +
          Number(duration[4] ?? 0) / 60,
      )
    : 0;
}

function instructionText(value: typeof Instructions.Type, depth = 0): string[] {
  if (depth > 10)
    throw new RecipeImportError({
      message: "This recipe has unsupported instruction nesting. Please add it manually.",
    });

  if (Schema.is(Schema.String)(value)) return [plainText(value)].filter(Boolean);

  if (Schema.is(Schema.Array(Schema.Union([Schema.String, Step])))(value))
    return value.flatMap((item) => instructionText(item, depth + 1));

  return value.itemListElement?.length
    ? instructionText(value.itemListElement, depth + 1)
    : instructionText(value.text ?? "", depth + 1);
}

/** An ingredient-like list item on the page and the heading in effect where it starts. */
interface PageItem {
  readonly text: string;
  readonly section?: string | undefined;
  readonly heading: number;
}

/** Cleans a page heading into a section name; card headings such as "Ingredients" are not sections. */
function sectionName(text: string) {
  const heading = plainText(text).replace(/:$/, "").trim();

  if (
    !heading ||
    /^(?:ingredients?|instructions|directions|method|preparation|equipment|notes?)\b/i.test(heading)
  )
    return;

  // Headings often arrive as "FOR THE SAUCE:"; keep the words, not the shouting or colon.
  const name =
    heading === heading.toUpperCase() ? heading.charAt(0) + heading.slice(1).toLowerCase() : heading;

  // Case changes can lengthen text, so the stored limit is checked last.
  return name.length <= 100 ? name : undefined;
}

// NYT Cooking keeps ingredient headings in its Next.js page data rather than its HTML.
function nytItems(html: string): PageItem[] | undefined {
  const script = html.match(/<script\b[^>]*\bid\s*=\s*["']__NEXT_DATA__["'][^>]*>([\s\S]*?)<\/script\s*>/i);

  if (!script) return;
  let json: unknown;

  try {
    json = JSON.parse(script[1]);
  } catch {
    return;
  }

  const page = Schema.decodeUnknownOption(NytPage)(json);

  if (Option.isNone(page)) return;
  const text = (node: ProseNode): string => node.text ?? (node.content ?? []).map(text).join("");
  const items: PageItem[] = [];
  let section: string | undefined;
  let heading = 0;

  for (const node of page.value.props.pageProps.scoopRecipe.ingredients.doc.content ?? []) {
    if (/^h[1-6]$/.test(node.type)) {
      heading++;
      section = sectionName(text(node));
    } else if (node.type.endsWith("_list"))
      for (const item of node.content ?? []) items.push({ text: text(item), section, heading });
  }

  return items;
}

// Recipe plugins (WP Recipe Maker, Tasty, Mediavine, Jetpack) render ingredient groups as a
// heading followed by list items; headings and items are read in document order. Only text
// inside list items and headings is collected, and each buffer is capped, so large pages stay cheap.
async function htmlItems(html: string) {
  const items: PageItem[] = [];
  let section: string | undefined;
  let heading = 0;
  let depth = 0;

  let item:
    | { text: string; depth: number; section: string | undefined; heading: number; done: boolean }
    | undefined;

  let title: { text: string } | undefined;

  const append = (buffer: { text: string }, text: string) => {
    if (buffer.text.length < 4100) buffer.text += text;
  };

  // An item ends at its end tag, at a sibling <li> that omits the previous end tag, or with its list.
  const finish = () => {
    if (item && !item.done) {
      item.done = true;
      items.push({ text: item.text, section: item.section, heading: item.heading });
    }

    item = undefined;
  };

  const rewriter = new HTMLRewriter()
    .on("ul, ol", {
      element(element) {
        depth++;
        element.onEndTag(() => {
          depth--;

          if (item && item.depth > depth) finish();
        });
      },
    })
    // Group headings are h3–h6 or plugin group names; h1/h2 usually title the post or recipe card.
    .on("h3, h4, h5, h6, [class*='group-name'], [class*='group-title']", {
      element(element) {
        const buffer = { text: "" };
        title = buffer;
        element.onEndTag(() => {
          if (title === buffer) title = undefined;
          heading++;
          section = sectionName(buffer.text);
        });
      },
      text(chunk) {
        if (title) append(title, chunk.text);
      },
    })
    .on("li", {
      element(element) {
        // A nested list's items belong to the outer item and are not ingredients themselves.
        if (item && item.depth < depth) return;
        finish();
        const current = { text: "", depth, section, heading, done: false };
        item = current;
        element.onEndTag(() => {
          if (item === current) finish();
        });
      },
      text(chunk) {
        if (item && item.depth === depth) append(item, chunk.text);
      },
    });

  try {
    await rewriter.transform(new Response(html)).text();
  } catch {
    // Headings are optional; a page the parser can't scan still imports, without sections.
    return [];
  }

  finish();

  return items;
}

const comparable = (text: string) =>
  plainText(text)
    .replace(/[¼½¾⅓⅔⅛⅜⅝⅞]/g, (value) => ` ${fractions.get(value)}`)
    .replace(/⁄/g, "/")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}/.]+/gu, " ")
    .trim();

/**
 * Assigns each ingredient line the heading above its matching page list item. The lines must
 * match consecutive list items in order, and a heading that also covers unrelated list items
 * (such as a recipe title above servings and time), or one repeating the recipe title, is not a section.
 */
function pageSections(items: readonly PageItem[], lines: readonly string[], title: string) {
  const wanted = lines.map(comparable);
  const recipeTitle = comparable(title);
  let sections: (string | undefined)[] = [];
  let stale = -1;

  for (const item of items) {
    if (sections.length === wanted.length) break;
    const text = comparable(item.text);

    const matches = (index: number) =>
      !!wanted[index] && (text === wanted[index] || text.includes(wanted[index]));

    if (!matches(sections.length)) {
      sections = [];

      if (!matches(0)) {
        stale = item.heading;
        continue;
      }
    }

    sections.push(
      item.heading === stale || (item.section !== undefined && comparable(item.section) === recipeTitle)
        ? undefined
        : item.section,
    );
  }

  return sections.length === wanted.length ? grouped(sections) : undefined;
}

/** Requires at least two groups and names an unnamed leading group "Main"; otherwise no sections. */
function grouped(sections: readonly (string | undefined)[]) {
  const first = sections.findIndex((section) => section !== undefined);

  if (first < 0 || sections.slice(first).includes(undefined)) return;
  const named = sections.map((section) => section ?? "Main");

  return new Set(named).size < 2 ? undefined : named;
}

async function recipeDraft(
  data: typeof RecipeData.Type,
  source: string,
  items: () => Promise<readonly PageItem[]>,
) {
  const instructions = instructionText(data.recipeInstructions);

  // Some publishers list headings such as "For the sauce:" as ingredient lines; they head the
  // lines after them instead of becoming ingredients, but only when they form real groups.
  const headed: string[] = [];
  const listed: (string | undefined)[] = [];
  let heading: string | undefined;

  for (const line of data.recipeIngredient) {
    const text = plainText(line);

    if (text.endsWith(":") && !/\d/.test(text) && text.length <= 101) heading = sectionName(text) ?? "";
    else {
      headed.push(line);
      listed.push(heading || undefined);
    }
  }

  const listedSections = heading === undefined ? undefined : grouped(listed);
  const lines = listedSections ? headed : data.recipeIngredient;

  // Collection pages and partial metadata must never become apparently complete recipes.
  if (
    !plainText(data.name) ||
    !lines.length ||
    lines.some((line) => !plainText(line)) ||
    !instructions.length
  )
    return;

  const minutes =
    durationMinutes(data.totalTime) || durationMinutes(data.prepTime) + durationMinutes(data.cookTime);

  const yieldText = String(Array.isArray(data.recipeYield) ? data.recipeYield[0] : (data.recipeYield ?? ""));
  const servings = Number(yieldText.match(/\d+(?:\.\d+)?/)?.[0] ?? 0);
  const ingredients = lines.map(parseIngredient);
  const sections = listedSections ?? pageSections(await items(), lines, data.name);
  const image = Schema.is(Schema.Array(Image))(data.image) ? data.image[0] : data.image;

  const warnings = ingredients.flatMap((item, index) =>
    item.review
      ? [
          `Review ingredient ${index + 1}: “${lines[index]}”. Its original wording is preserved; set the quantity and unit before saving.`,
        ]
      : [],
  );

  const validTime = minutes > 0 && minutes <= 10000;
  const validYield = servings > 0 && servings <= 100;

  if (!validTime)
    warnings.push(
      "The page did not provide a usable total time. Time is set to 1 minute as a placeholder; correct it before saving.",
    );

  if (!validYield)
    warnings.push(
      "The page did not provide usable servings. Servings are set to 1 as a placeholder; correct them before saving.",
    );
  let photo = "";

  try {
    const candidate = new URL(Schema.is(Schema.String)(image) ? image : (image?.url ?? ""), source);

    if (
      image &&
      ["https:", "http:"].includes(candidate.protocol) &&
      !candidate.username &&
      !candidate.password
    )
      photo = candidate.href;
  } catch {
    /* An optional unusable image must not discard a complete recipe. */
  }

  return {
    recipe: {
      id: crypto.randomUUID(),
      title: plainText(data.name),
      description: plainText(data.description ?? ""),
      servings: validYield ? servings : 1,
      minutes: validTime ? minutes : 1,
      category: "",
      source,
      photo,
      ingredients: ingredients.map((item, index) => ({
        ...item.ingredient,
        originalText: plainText(lines[index]),
        ...(sections && { section: sections[index] }),
      })),
      instructions,
    },
    warnings,
  };
}

async function structuredHtml(html: string) {
  const fields = {
    name: new Array<string>(),
    recipeYield: new Array<string>(),
    totalTime: new Array<string>(),
    prepTime: new Array<string>(),
    cookTime: new Array<string>(),
    description: new Array<string>(),
    image: new Array<string>(),
    recipeIngredient: new Array<string>(),
    recipeInstructions: new Array<string>(),
  };

  let seen = false;
  let active = false;
  let nested = 0;
  let excluded = 0;

  const voidTags = new Set([
    "area",
    "base",
    "br",
    "col",
    "embed",
    "hr",
    "img",
    "input",
    "link",
    "meta",
    "param",
    "source",
    "track",
    "wbr",
  ]);

  const rewriter = new HTMLRewriter().on("[itemscope], [class]", {
    element(element) {
      const classes = (element.getAttribute("class") ?? "").split(/\s+/);
      const types = (element.getAttribute("itemtype") ?? "").split(/\s+/);
      const microdata = element.getAttribute("itemscope") !== null;

      const recipe =
        classes.some((name) => name === "h-recipe" || name === "hrecipe") ||
        (microdata && types.some((type) => /^https?:\/\/schema.org\/Recipe$/.test(type)));

      if (voidTags.has(element.tagName)) return;

      if (!seen && recipe) {
        seen = true;
        active = true;
        element.onEndTag(() => {
          active = false;
        });

        return;
      }

      const microformat = classes.some(
        (name) => /^h-[a-z]/.test(name) || ["hrecipe", "vcard", "hreview", "hentry"].includes(name),
      );

      if (!active || (!microdata && !microformat)) return;

      // Descendant entities own their properties, not the outer recipe. Only
      // explicitly linked instruction sections/steps contribute instruction text.
      const properties = (element.getAttribute("itemprop") ?? "").split(/\s+/);

      const instruction =
        microdata &&
        !microformat &&
        excluded === 0 &&
        (properties.includes("recipeInstructions") ||
          (nested > 0 && properties.includes("itemListElement"))) &&
        types.some((type) => /^https?:\/\/schema.org\/(?:HowToStep|HowToSection|ItemList)$/.test(type));

      nested++;

      if (!instruction) excluded++;
      element.onEndTag(() => {
        nested--;

        if (!instruction) excluded--;
      });
    },
  });

  const classes = new Map(
    Object.entries({
      name: ".p-name, .fn",
      recipeYield: ".p-yield, .yield",
      recipeInstructions: ".e-instructions, .instructions",
      recipeIngredient: ".p-ingredient, .ingredient",
    }),
  );

  for (const [key, values] of Object.entries(fields)) {
    const extra = classes.get(key);
    const selector = `[itemprop~="${key}"]${extra ? `, ${extra}` : ""}`;
    let value: string | undefined;
    let attribute = false;
    const owned = () => active && excluded === 0 && (nested === 0 || key === "recipeInstructions");
    rewriter.on(selector, {
      element(element) {
        if (!owned() || value !== undefined) return;

        const content =
          element.getAttribute("content") ??
          element.getAttribute("datetime") ??
          (key === "image" ? element.getAttribute("src") : null);

        attribute = content !== null;
        value = content ?? "";

        if (["meta", "img", "br", "link"].includes(element.tagName)) {
          values.push(value);
          value = undefined;

          return;
        }

        element.onEndTag(() => {
          if (value !== undefined) values.push(value);
          value = undefined;
        });
      },
      text(chunk) {
        if (owned() && value !== undefined && !attribute) value += chunk.text;
      },
    });

    if (key === "recipeInstructions")
      rewriter.on("p, li, br", {
        element() {
          if (owned() && value !== undefined && !attribute) value += "\n\n";
        },
      });
  }

  await rewriter.transform(new Response(html)).text();

  return {
    "@type": "Recipe" as const,
    name: fields.name[0] ?? "",
    description: fields.description[0],
    image: fields.image[0],
    recipeYield: fields.recipeYield[0],
    totalTime: fields.totalTime[0],
    prepTime: fields.prepTime[0],
    cookTime: fields.cookTime[0],
    recipeIngredient: fields.recipeIngredient,
    recipeInstructions: fields.recipeInstructions.flatMap((value) =>
      value.split("\n\n").map(plainText).filter(Boolean),
    ),
  };
}

/** Reads JSON-LD or structured HTML into an unsaved draft; missing timing/yield require review. */
export async function parseRecipeHtml(html: string, source: string) {
  // The page is only scanned for headings when the recipe data lacks them, once per import.
  let scanned: Promise<readonly PageItem[]> | undefined;
  const items = () => (scanned ??= Promise.resolve(nytItems(html) ?? htmlItems(html)));

  const scripts = html.matchAll(
    /<script\b[^>]*\btype\s*=\s*["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script\s*>/gi,
  );

  for (const script of scripts) {
    let json: unknown;

    try {
      json = JSON.parse(script[1]);
    } catch {
      continue;
    }

    const candidates: unknown[] = [json];

    while (candidates.length) {
      const candidate = candidates.shift();

      if (Schema.is(Schema.Array(Schema.Unknown))(candidate)) {
        candidates.push(...candidate);
        continue;
      }

      const graph = Schema.decodeUnknownOption(Graph)(candidate);

      if (Option.isSome(graph)) candidates.push(...graph.value["@graph"]);
      const parsed = Schema.decodeUnknownOption(RecipeData)(candidate);

      if (Option.isNone(parsed) || !parsed.value["@type"].includes("Recipe")) continue;
      const draft = await recipeDraft(parsed.value, source, items);

      if (draft) return draft;
    }
  }

  const draft = await recipeDraft(await structuredHtml(html), source, items);

  if (draft) return draft;
  throw new RecipeImportError({
    message:
      "No supported recipe data was found. Use an individual recipe page, try an unlocked share link, or add the recipe manually.",
  });
}

/** Fetches a public recipe page with at most three revalidated redirects, bounded to 20 seconds and 5 MB. */
export const importRecipe = Effect.fn("recipe.download")(function* (source: string) {
  const parse = (href: string) => Effect.try({ try: () => recipeUrl(href), catch: () => unreadable() });

  const first = yield* Effect.try({
    try: () => recipeUrl(source),
    catch: () => new RecipeImportError({ message: "Use an HTTPS recipe link from a public website." }),
  });

  // The scope cancels every response body this import does not read, including redirect hops.
  const client = (yield* HttpClient.HttpClient).pipe(HttpClient.filterStatusOk, HttpClient.withScope);
  const pages = (yield* HttpClient.HttpClient).pipe(HttpClient.withScope);

  const html = yield* Effect.gen(function* () {
    let url = first;

    for (let redirects = 0; ; redirects++) {
      yield* publicHost(client, url);
      const response = yield* pages.get(url, { headers: { Accept: "text/html" } });

      if ([301, 302, 303, 307, 308].includes(response.status)) {
        const location = response.headers.location;

        if (!location || redirects >= 3) return yield* unreadable();
        url = yield* parse(new URL(location, url).href);
        continue;
      }

      if (response.status < 200 || response.status >= 300) return yield* unreadable();

      const decoder = new TextDecoder();
      let text = "";
      let size = 0;

      yield* response.stream.pipe(
        Stream.runForEach((chunk) => {
          size += chunk.byteLength;

          if (size > 5_000_000)
            return Effect.fail(
              new RecipeImportError({ message: "This recipe page is too large to import." }),
            );
          text += decoder.decode(chunk, { stream: true });

          return Effect.void;
        }),
      );

      if (!size)
        return yield* new RecipeImportError({
          message: "The recipe page was empty. Try another recipe link or add the recipe manually.",
        });

      return text + decoder.decode();
    }
  }).pipe(
    Effect.catchTags({
      HttpClientError: () => Effect.fail(unreadable()),
      SchemaError: () => Effect.fail(unreadable()),
    }),
    Effect.timeoutOrElse({ duration: "20 seconds", orElse: () => Effect.fail(unreadable()) }),
    Effect.scoped,
  );

  // The parser reports unsupported pages by throwing RecipeImportError; anything else is unexpected.
  return yield* Effect.tryPromise({
    try: () => parseRecipeHtml(html, source),
    catch: (cause) =>
      Schema.is(RecipeImportError)(cause)
        ? cause
        : new RecipeImportError({
            message: "The recipe couldn’t be imported. Check the link or add the recipe manually.",
          }),
  });
}, privateHttp);
